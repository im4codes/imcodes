/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { h } from 'preact';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/preact';
import { useState } from 'preact/hooks';

const apiFetchMock = vi.fn();
let mockExpectedUserId: string | null = null;
let mockApiBaseUrl = 'https://im.test';
let mockAuthIdentityEpoch = 1;
const mockAuthIdentityListeners = new Set<() => void>();

function setMockAuthIdentity(userId: string | null, baseUrl = mockApiBaseUrl): void {
  mockExpectedUserId = userId;
  mockApiBaseUrl = baseUrl;
  mockAuthIdentityEpoch += 1;
  for (const listener of [...mockAuthIdentityListeners]) listener();
}

let mockTranslateOverride: ((key: string) => string) | null = null;

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => {
      if (mockTranslateOverride) return mockTranslateOverride(key);
      const map: Record<string, string> = {
        'quick_input.tab_quick': 'Quick',
        'quick_input.add_command': 'Add command',
        'quick_input.add_phrase': 'Add phrase',
        'quick_input.clear_history': 'Clear history',
        'quick_input.loading': 'Loading',
        'quick_input.commands': 'Commands',
        'quick_input.phrases': 'Phrases',
        'quick_input.tab_files': 'Files',
        'quick_input.history': 'History',
        'quick_input.this_session': 'This session',
        'quick_input.all': 'All',
        'quick_input.no_history_session': 'No session history',
        'quick_input.no_history': 'No history',
        'quick_input.no_history_matches': 'No matching history',
        'quick_input.search_history_placeholder': 'Filter history…',
        'quick_input.newer': 'Newer',
        'quick_input.older': 'Older',
        'quick_input.confirm_delete': 'Delete?',
        'quick_input.label_command': 'Command',
        'quick_input.label_phrase': 'Phrase',
        'quick_input.placeholder_phrase': 'phrase',
        'quick_input.manage': 'Manage',
        'quick_input.done': 'Done',
        'quick_input.manage_done': 'Done',
        'quick_input.my_phrases': 'My Phrases',
        'quick_input.builtin_phrases': 'Built-in',
        'quick_input.my_commands': 'My Commands',
        'quick_input.builtin_commands': 'Built-in',
        'quick_input.copy_item': 'Copy',
        'quick_input.copied_item': 'Copied',
        'quick_input.edit_item': 'Edit',
        'quick_input.delete_item': 'Delete',
      };
      return map[key] ?? key;
    },
  }),
}));

vi.mock('../../src/components/file-browser-lazy.js', async () => {
  const { h } = await import('preact');
  return {
    FileBrowser: (props: { onConfirm: (paths: string[]) => void }) =>
      h('button', { type: 'button', onClick: () => props.onConfirm(['/repo/src/a.ts']) }, 'mock-file-confirm'),
  };
});
vi.mock('../../src/api.js', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  getExpectedUserId: () => mockExpectedUserId,
  getApiBaseUrl: () => mockApiBaseUrl,
  getAuthIdentityEpoch: () => mockAuthIdentityEpoch,
  subscribeAuthIdentityChange: (listener: () => void) => {
    mockAuthIdentityListeners.add(listener);
    return () => { mockAuthIdentityListeners.delete(listener); };
  },
}));

import {
  QuickInputPanel,
  useQuickData,
  notifyQuickDataUpdatedFromServer,
  notifyQuickDataReconnect,
  __resetQuickDataForTests,
  __simulateReloadForTests,
  recordHistoryEntry,
  formatHistoryTimestamp,
  getHistoryTimestamp,
  getAccountHistory,
  mergeQuickDataThreeWay,
  mergeQuickDataForHydration,
  normalizeQuickData,
  sanitizeQuickDataForSync,
  SESSION_HISTORY_MAX,
  GLOBAL_HISTORY_MAX,
  CUSTOM_LIST_MAX,
  type QuickData,
} from '../../src/components/QuickInputPanel.js';
import { AGY_SDK_PROVIDER_ID } from '../../../shared/agy-agent.js';

describe('QuickInputPanel history scope', () => {
  const defaultWidth = window.innerWidth;
  const defaultHeight = window.innerHeight;

  beforeEach(() => {
    apiFetchMock.mockReset();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: defaultWidth });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: defaultHeight });
  });

  afterEach(() => {
    mockTranslateOverride = null;
    cleanup();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: defaultWidth });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: defaultHeight });
  });

  it('shows the built-in workflow fixed phrases', () => {
    render(
      <QuickInputPanel
        open
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onSend={vi.fn()}
        agentType="codex-sdk"
        sessionName="session-a"
        data={{ history: [], sessionHistory: {}, commands: [], phrases: [] }}
        loaded
        onAddCommand={vi.fn()}
        onAddPhrase={vi.fn()}
        onRemoveCommand={vi.fn()}
        onRemovePhrase={vi.fn()}
        onRemoveHistory={vi.fn()}
        onRemoveSessionHistory={vi.fn()}
        onClearHistory={vi.fn()}
        onClearSessionHistory={vi.fn()}
      />,
    );

    const phraseButtons = Array.from(document.querySelectorAll('[data-qp-section="phrase"] .qp-chip-default'))
      .map((el) => el.textContent?.trim());
    expect(phraseButtons).toEqual([
      'continue',
      'yes',
      'fix',
      'pull',
      'commit&push',
      'CI failed, fix',
    ]);
    expect(screen.queryByRole('button', { name: 'write tests' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'explain' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'refactor this' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'check errors' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'test & push' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'LGTM, commit' })).toBeNull();
  });

  it('renders localized command labels and phrases in zh-CN while always sending canonical slash commands', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const zhDict = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../src/i18n/locales/zh-CN.json'), 'utf8')) as Record<string, unknown>;
    mockTranslateOverride = (key: string) => {
      const val = key.split('.').reduce<unknown>(
        (node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined),
        zhDict,
      );
      return typeof val === 'string' ? val : key;
    };
    const onSend = vi.fn();
    render(
      <QuickInputPanel
        open
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onSend={onSend}
        agentType="codex-sdk"
        sessionName="session-zh"
        data={{ history: [], sessionHistory: {}, commands: [], phrases: [] }}
        loaded
        onAddCommand={vi.fn()}
        onAddPhrase={vi.fn()}
        onRemoveCommand={vi.fn()}
        onRemovePhrase={vi.fn()}
        onRemoveHistory={vi.fn()}
        onRemoveSessionHistory={vi.fn()}
        onClearHistory={vi.fn()}
        onClearSessionHistory={vi.fn()}
      />,
    );

    const stopBtn = document.querySelector('[data-builtin-command="/stop"]') as HTMLButtonElement;
    expect(stopBtn).toBeTruthy();
    expect(stopBtn.querySelector('.qp-chip-cmd')?.textContent).toBe('/stop');
    expect(stopBtn.querySelector('.qp-chip-label')?.textContent).toBe('停止');
    expect(stopBtn.getAttribute('title')).toBe('立即停止当前生成或任务');
    expect(document.querySelector('[data-builtin-command="/clear"] .qp-chip-label')?.textContent).toBe('清空');
    expect(document.querySelector('[data-builtin-command="/handoff"] .qp-chip-label')?.textContent).toBe('交接');
    expect(document.querySelector('[data-builtin-command="/model"] .qp-chip-label')?.textContent).toBe('模型');

    fireEvent.click(stopBtn);
    expect(onSend).toHaveBeenCalledWith('/stop');

    const phraseButtons = Array.from(document.querySelectorAll('[data-qp-section="phrase"] .qp-chip-default'));
    expect(phraseButtons.map((el) => el.textContent?.trim())).toEqual([
      '继续',
      '好的',
      '修复',
      '拉取代码',
      '提交并推送',
      'CI 失败，修复一下',
    ]);
    fireEvent.click(phraseButtons[1]!);
    expect(onSend).toHaveBeenCalledWith('好的');
  });

  it('suppresses redundant command label suffixes in English locale', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const enDict = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../src/i18n/locales/en.json'), 'utf8')) as Record<string, unknown>;
    mockTranslateOverride = (key: string) => {
      const val = key.split('.').reduce<unknown>(
        (node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined),
        enDict,
      );
      return typeof val === 'string' ? val : key;
    };
    render(
      <QuickInputPanel
        open
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onSend={vi.fn()}
        agentType="codex-sdk"
        sessionName="session-en"
        data={{ history: [], sessionHistory: {}, commands: [], phrases: [] }}
        loaded
        onAddCommand={vi.fn()}
        onAddPhrase={vi.fn()}
        onRemoveCommand={vi.fn()}
        onRemovePhrase={vi.fn()}
        onRemoveHistory={vi.fn()}
        onRemoveSessionHistory={vi.fn()}
        onClearHistory={vi.fn()}
        onClearSessionHistory={vi.fn()}
      />,
    );

    expect(document.querySelectorAll('[data-qp-section="command"] .qp-chip-label').length).toBe(0);
    expect(document.querySelector('[data-builtin-command="/stop"]')?.textContent?.trim()).toBe('/stop');
    expect(document.querySelector('[data-builtin-command="/fast on"]')?.textContent?.trim()).toBe('/fast on');
  });

  it('renders multiline history previews with a visible return marker while selecting raw text', () => {
    const onSelect = vi.fn();
    const multiline = '测试\n换行';
    render(
      <QuickInputPanel
        open
        onClose={vi.fn()}
        onSelect={onSelect}
        onSend={vi.fn()}
        agentType="codex-sdk"
        sessionName="session-a"
        data={{ history: [], sessionHistory: { 'session-a': [multiline] }, commands: [], phrases: [] }}
        loaded
        onAddCommand={vi.fn()}
        onAddPhrase={vi.fn()}
        onRemoveCommand={vi.fn()}
        onRemovePhrase={vi.fn()}
        onRemoveHistory={vi.fn()}
        onRemoveSessionHistory={vi.fn()}
        onClearHistory={vi.fn()}
        onClearSessionHistory={vi.fn()}
      />,
    );

    const preview = screen.getByText('测试 ↵ 换行');
    fireEvent.click(preview.closest('.qp-item')!);

    expect(onSelect).toHaveBeenCalledWith(multiline);
  });

  it('opens below the trigger when the quick-input trigger is high in the viewport', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
    const anchor = document.createElement('div');
    anchor.getBoundingClientRect = () => ({
      x: 248, y: 0, top: 92, left: 248, right: 328, bottom: 120, width: 80, height: 28,
      toJSON() { return {}; },
    } as DOMRect);

    const { container } = render(
      <QuickInputPanel
        open
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onSend={vi.fn()}
        agentType="claude-code"
        sessionName="session-a"
        data={{ history: [], sessionHistory: {}, commands: [], phrases: [] }}
        loaded
        onAddCommand={vi.fn()}
        onAddPhrase={vi.fn()}
        onRemoveCommand={vi.fn()}
        onRemovePhrase={vi.fn()}
        onRemoveHistory={vi.fn()}
        onRemoveSessionHistory={vi.fn()}
        onClearHistory={vi.fn()}
        onClearSessionHistory={vi.fn()}
        anchorRef={{ current: anchor }}
      />,
    );

    const panel = document.querySelector('.qp') as HTMLElement;
    expect(panel.style.position).toBe('fixed');
    expect(panel.style.top).toBe('126px');
    expect(panel.style.bottom).toBe('auto'); // must clear CSS default to prevent squeeze
    expect(panel.style.left).toBe('248px');
    expect(panel.style.width).toBe('960px');
    expect(panel.style.maxHeight).toBe('712px');
  });

  it('can toggle from closed to open without dropping the panel render', () => {
    function Wrapper() {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <button onClick={() => setOpen((prev) => !prev)}>toggle-quick-panel</button>
          <QuickInputPanel
            open={open}
            onClose={() => setOpen(false)}
            onSelect={vi.fn()}
            onSend={vi.fn()}
            agentType="claude-code"
            sessionName="session-a"
            data={{ history: [], sessionHistory: {}, commands: [], phrases: [] }}
            loaded
            onAddCommand={vi.fn()}
            onAddPhrase={vi.fn()}
            onRemoveCommand={vi.fn()}
            onRemovePhrase={vi.fn()}
            onRemoveHistory={vi.fn()}
            onRemoveSessionHistory={vi.fn()}
            onClearHistory={vi.fn()}
            onClearSessionHistory={vi.fn()}
          />
        </div>
      );
    }

    render(<Wrapper />);
    expect(document.querySelector('.qp')).toBeNull();

    fireEvent.click(screen.getByText('toggle-quick-panel'));

    expect(document.querySelector('.qp')).toBeTruthy();
  });

  it('opens above the trigger when the quick-input trigger is low in the viewport', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
    const anchor = document.createElement('div');
    anchor.getBoundingClientRect = () => ({
      x: 248, y: 0, top: 700, left: 248, right: 328, bottom: 728, width: 80, height: 28,
      toJSON() { return {}; },
    } as DOMRect);

    const { container } = render(
      <QuickInputPanel
        open
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onSend={vi.fn()}
        agentType="claude-code"
        sessionName="session-a"
        data={{ history: [], sessionHistory: {}, commands: [], phrases: [] }}
        loaded
        onAddCommand={vi.fn()}
        onAddPhrase={vi.fn()}
        onRemoveCommand={vi.fn()}
        onRemovePhrase={vi.fn()}
        onRemoveHistory={vi.fn()}
        onRemoveSessionHistory={vi.fn()}
        onClearHistory={vi.fn()}
        onClearSessionHistory={vi.fn()}
        anchorRef={{ current: anchor }}
      />,
    );

    const panel = document.querySelector('.qp') as HTMLElement;
    expect(panel.style.position).toBe('fixed');
    expect(panel.style.top).toBe('auto'); // must clear to prevent squeeze
    expect(panel.style.bottom).toBe('150px');
    expect(panel.style.left).toBe('248px');
    expect(panel.style.width).toBe('960px');
    expect(panel.style.maxHeight).toBe('688px');
  });

  it('never sets both top and bottom to pixel values (would squeeze panel to a thin line)', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });

    // Test with trigger at bottom (open above)
    const anchorBottom = document.createElement('div');
    anchorBottom.getBoundingClientRect = () => ({
      x: 10, y: 0, top: 800, left: 10, right: 90, bottom: 828, width: 80, height: 28,
      toJSON() { return {}; },
    } as DOMRect);

    const { unmount: u1 } = render(
      <QuickInputPanel
        open onClose={vi.fn()} onSelect={vi.fn()} onSend={vi.fn()}
        agentType="claude-code" sessionName="s" loaded
        data={{ history: [], sessionHistory: {}, commands: [], phrases: [] }}
        onAddCommand={vi.fn()} onAddPhrase={vi.fn()}
        onRemoveCommand={vi.fn()} onRemovePhrase={vi.fn()}
        onRemoveHistory={vi.fn()} onRemoveSessionHistory={vi.fn()}
        onClearHistory={vi.fn()} onClearSessionHistory={vi.fn()}
        anchorRef={{ current: anchorBottom }}
      />,
    );
    let panel = document.querySelector('.qp') as HTMLElement;
    // When opening above: bottom is a pixel value, top must be 'auto'
    expect(panel.style.bottom).not.toBe('');
    expect(panel.style.top).toBe('auto');
    // maxHeight must allow real content, not a thin line
    expect(parseInt(panel.style.maxHeight)).toBeGreaterThan(100);
    u1();

    // Test with trigger at top (open below)
    const anchorTop = document.createElement('div');
    anchorTop.getBoundingClientRect = () => ({
      x: 10, y: 0, top: 40, left: 10, right: 90, bottom: 68, width: 80, height: 28,
      toJSON() { return {}; },
    } as DOMRect);

    render(
      <QuickInputPanel
        open onClose={vi.fn()} onSelect={vi.fn()} onSend={vi.fn()}
        agentType="claude-code" sessionName="s" loaded
        data={{ history: [], sessionHistory: {}, commands: [], phrases: [] }}
        onAddCommand={vi.fn()} onAddPhrase={vi.fn()}
        onRemoveCommand={vi.fn()} onRemovePhrase={vi.fn()}
        onRemoveHistory={vi.fn()} onRemoveSessionHistory={vi.fn()}
        onClearHistory={vi.fn()} onClearSessionHistory={vi.fn()}
        anchorRef={{ current: anchorTop }}
      />,
    );
    panel = document.querySelector('.qp') as HTMLElement;
    // When opening below: top is a pixel value, bottom must be 'auto'
    expect(panel.style.top).not.toBe('');
    expect(panel.style.top).not.toBe('auto');
    expect(panel.style.bottom).toBe('auto');
    expect(parseInt(panel.style.maxHeight)).toBeGreaterThan(100);
  });

  it('shows account-wide history when All is selected, including entries from other sessions', () => {
    const data: QuickData = {
      history: ['global shared'],
      sessionHistory: {
        'session-a': ['session a newest'],
        'session-b': ['session b newest', 'session b older'],
      },
      commands: [],
      phrases: [],
    };

    render(
      <QuickInputPanel
        open
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onSend={vi.fn()}
        agentType="claude-code"
        sessionName="session-a"
        data={data}
        loaded
        onAddCommand={vi.fn()}
        onAddPhrase={vi.fn()}
        onRemoveCommand={vi.fn()}
        onRemovePhrase={vi.fn()}
        onRemoveHistory={vi.fn()}
        onRemoveSessionHistory={vi.fn()}
        onClearHistory={vi.fn()}
        onClearSessionHistory={vi.fn()}
      />,
    );

    expect(screen.getByText('session a newest')).toBeDefined();
    expect(screen.queryByText('session b newest')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'All' }));

    expect(screen.getByText('global shared')).toBeDefined();
    expect(screen.getByText('session a newest')).toBeDefined();
    expect(screen.getByText('session b newest')).toBeDefined();
    expect(screen.getByText('session b older')).toBeDefined();
  });

  it('closes after inserting paths from the Files tab', () => {
    const onClose = vi.fn();
    const onAppendPaths = vi.fn();

    render(
      <QuickInputPanel
        open
        onClose={onClose}
        onSelect={vi.fn()}
        onSend={vi.fn()}
        agentType="claude-code"
        sessionName="session-a"
        data={{ history: [], sessionHistory: {}, commands: [], phrases: [] }}
        loaded
        onAddCommand={vi.fn()}
        onAddPhrase={vi.fn()}
        onRemoveCommand={vi.fn()}
        onRemovePhrase={vi.fn()}
        onRemoveHistory={vi.fn()}
        onRemoveSessionHistory={vi.fn()}
        onClearHistory={vi.fn()}
        onClearSessionHistory={vi.fn()}
        ws={{} as never}
        sessionCwd="/repo"
        onAppendPaths={onAppendPaths}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Files/ }));
    fireEvent.click(screen.getByText('mock-file-confirm'));

    expect(onAppendPaths).toHaveBeenCalledWith(['@src/a.ts ']);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows ten history rows on the first page before paginating', () => {
    const sessionItems = Array.from({ length: 11 }, (_, index) => `session history ${index + 1}`);
    render(
      <QuickInputPanel
        open
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onSend={vi.fn()}
        agentType="claude-code"
        sessionName="session-a"
        data={{ history: [], sessionHistory: { 'session-a': sessionItems }, commands: [], phrases: [] }}
        loaded
        onAddCommand={vi.fn()}
        onAddPhrase={vi.fn()}
        onRemoveCommand={vi.fn()}
        onRemovePhrase={vi.fn()}
        onRemoveHistory={vi.fn()}
        onRemoveSessionHistory={vi.fn()}
        onClearHistory={vi.fn()}
        onClearSessionHistory={vi.fn()}
      />,
    );

    expect(screen.getByText('session history 10')).toBeDefined();
    expect(screen.queryByText('session history 11')).toBeNull();
    expect(screen.getByRole('button', { name: 'Older' })).toBeDefined();
  });

  it('removes a custom phrase when Manage mode is enabled and delete is confirmed', () => {
    const removePhrase = vi.fn();
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(
      <QuickInputPanel
        open
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onSend={vi.fn()}
        agentType="claude-code"
        sessionName="session-a"
        data={{ history: [], sessionHistory: {}, commands: [], phrases: ['custom phrase'] }}
        loaded
        onAddCommand={vi.fn()}
        onAddPhrase={vi.fn()}
        onRemoveCommand={vi.fn()}
        onRemovePhrase={removePhrase}
        onRemoveHistory={vi.fn()}
        onRemoveSessionHistory={vi.fn()}
        onClearHistory={vi.fn()}
        onClearSessionHistory={vi.fn()}
      />,
    );

    expect(document.querySelector('[data-qp-section="phrase"] .qp-card-del-btn')).toBeNull();
    const manageButton = document.querySelector('[data-qp-section="phrase"] .qp-manage-btn') as HTMLButtonElement | null;
    expect(manageButton?.textContent).toBe('Manage');
    fireEvent.click(manageButton!);
    expect(manageButton?.textContent).toBe('Done');

    const deleteButton = document.querySelector('[data-qp-section="phrase"] .qp-custom-card .qp-card-del-btn') as HTMLButtonElement | null;
    expect(deleteButton).not.toBeNull();
    fireEvent.click(deleteButton!);

    expect(confirmSpy).toHaveBeenCalledWith('Delete?');
    expect(removePhrase).toHaveBeenCalledWith('custom phrase');
    confirmSpy.mockRestore();
  });

  it('removes a custom command when Manage mode is enabled and delete is confirmed', () => {
    const removeCommand = vi.fn();
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(
      <QuickInputPanel
        open
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onSend={vi.fn()}
        agentType="claude-code"
        sessionName="session-a"
        data={{ history: [], sessionHistory: {}, commands: ['/custom'], phrases: [] }}
        loaded
        onAddCommand={vi.fn()}
        onAddPhrase={vi.fn()}
        onRemoveCommand={removeCommand}
        onRemovePhrase={vi.fn()}
        onRemoveHistory={vi.fn()}
        onRemoveSessionHistory={vi.fn()}
        onClearHistory={vi.fn()}
        onClearSessionHistory={vi.fn()}
      />,
    );

    expect(document.querySelector('[data-qp-section="command"] .qp-card-del-btn')).toBeNull();
    fireEvent.click(document.querySelector('[data-qp-section="command"] .qp-manage-btn')!);

    const deleteButton = document.querySelector('[data-qp-section="command"] .qp-custom-card .qp-card-del-btn') as HTMLButtonElement | null;
    expect(deleteButton).not.toBeNull();
    fireEvent.click(deleteButton!);

    expect(confirmSpy).toHaveBeenCalledWith('Delete?');
    expect(removeCommand).toHaveBeenCalledWith('/custom');
    confirmSpy.mockRestore();
  });

  it('replaces a custom phrase when edited and committed in Manage mode', () => {
    const addPhrase = vi.fn();
    const removePhrase = vi.fn();
    render(
      <QuickInputPanel
        open
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onSend={vi.fn()}
        agentType="claude-code"
        sessionName="session-a"
        data={{ history: [], sessionHistory: {}, commands: [], phrases: ['custom phrase'] }}
        loaded
        onAddCommand={vi.fn()}
        onAddPhrase={addPhrase}
        onRemoveCommand={vi.fn()}
        onRemovePhrase={removePhrase}
        onRemoveHistory={vi.fn()}
        onRemoveSessionHistory={vi.fn()}
        onClearHistory={vi.fn()}
        onClearSessionHistory={vi.fn()}
      />,
    );

    expect(document.querySelector('[data-qp-section="phrase"] .qp-card-edit-btn')).toBeNull();
    fireEvent.click(document.querySelector('[data-qp-section="phrase"] .qp-manage-btn')!);

    const editButton = document.querySelector('[data-qp-section="phrase"] .qp-custom-card .qp-card-edit-btn') as HTMLButtonElement | null;
    expect(editButton).not.toBeNull();
    fireEvent.click(editButton!);

    const input = document.querySelector('.qp-edit-input') as HTMLInputElement | null;
    expect(input).not.toBeNull();
    fireEvent.input(input!, { target: { value: 'updated phrase' } });
    fireEvent.keyDown(input!, { key: 'Enter' });

    expect(removePhrase).toHaveBeenCalledWith('custom phrase');
    expect(addPhrase).toHaveBeenCalledWith('updated phrase');
  });

  it('replaces a custom command when edited and committed in Manage mode', () => {
    const addCommand = vi.fn();
    const removeCommand = vi.fn();
    render(
      <QuickInputPanel
        open
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onSend={vi.fn()}
        agentType="claude-code"
        sessionName="session-a"
        data={{ history: [], sessionHistory: {}, commands: ['/custom'], phrases: [] }}
        loaded
        onAddCommand={addCommand}
        onAddPhrase={vi.fn()}
        onRemoveCommand={removeCommand}
        onRemovePhrase={vi.fn()}
        onRemoveHistory={vi.fn()}
        onRemoveSessionHistory={vi.fn()}
        onClearHistory={vi.fn()}
        onClearSessionHistory={vi.fn()}
      />,
    );

    expect(document.querySelector('[data-qp-section="command"] .qp-card-edit-btn')).toBeNull();
    fireEvent.click(document.querySelector('[data-qp-section="command"] .qp-manage-btn')!);

    const editButton = document.querySelector('[data-qp-section="command"] .qp-custom-card .qp-card-edit-btn') as HTMLButtonElement | null;
    expect(editButton).not.toBeNull();
    fireEvent.click(editButton!);

    const input = document.querySelector('.qp-edit-input') as HTMLInputElement | null;
    expect(input).not.toBeNull();
    fireEvent.input(input!, { target: { value: '/updated' } });
    fireEvent.keyDown(input!, { key: 'Enter' });

    expect(removeCommand).toHaveBeenCalledWith('/custom');
    expect(addCommand).toHaveBeenCalledWith('/updated');
  });

  it('uses explicit default commands for copilot-sdk instead of the claude fallback', () => {
    render(
      <QuickInputPanel
        open
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onSend={vi.fn()}
        agentType="copilot-sdk"
        sessionName="session-copilot"
        data={{ history: [], sessionHistory: {}, commands: [], phrases: [] }}
        loaded
        onAddCommand={vi.fn()}
        onAddPhrase={vi.fn()}
        onRemoveCommand={vi.fn()}
        onRemovePhrase={vi.fn()}
        onRemoveHistory={vi.fn()}
        onRemoveSessionHistory={vi.fn()}
        onClearHistory={vi.fn()}
        onClearSessionHistory={vi.fn()}
      />,
    );

    const commandPills = Array.from(document.querySelectorAll('[data-qp-section="command"] .qp-chip-default')).map((el) => el.textContent?.trim());
    expect(commandPills).toContain('/clear');
    expect(commandPills).toContain('/model');
    expect(commandPills).toContain('/thinking');
    expect(commandPills).toContain('/compact');
  });

  it('uses explicit default commands for cursor-headless instead of the claude fallback', () => {
    render(
      <QuickInputPanel
        open
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onSend={vi.fn()}
        agentType="cursor-headless"
        sessionName="session-cursor"
        data={{ history: [], sessionHistory: {}, commands: [], phrases: [] }}
        loaded
        onAddCommand={vi.fn()}
        onAddPhrase={vi.fn()}
        onRemoveCommand={vi.fn()}
        onRemovePhrase={vi.fn()}
        onRemoveHistory={vi.fn()}
        onRemoveSessionHistory={vi.fn()}
        onClearHistory={vi.fn()}
        onClearSessionHistory={vi.fn()}
      />,
    );

    const commandPills = Array.from(document.querySelectorAll('[data-qp-section="command"] .qp-chip-default')).map((el) => el.textContent?.trim());
    expect(commandPills).toContain('/clear');
    expect(commandPills).toContain('/model');
    expect(commandPills).toContain('/compact');
    expect(commandPills).not.toContain('/thinking');
  });

  it('uses capability-safe Grok commands without exposing unsupported thinking controls', () => {
    render(
      <QuickInputPanel
        open
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onSend={vi.fn()}
        agentType="grok-sdk"
        sessionName="session-grok"
        data={{ history: [], sessionHistory: {}, commands: [], phrases: [] }}
        loaded
        onAddCommand={vi.fn()}
        onAddPhrase={vi.fn()}
        onRemoveCommand={vi.fn()}
        onRemovePhrase={vi.fn()}
        onRemoveHistory={vi.fn()}
        onRemoveSessionHistory={vi.fn()}
        onClearHistory={vi.fn()}
        onClearSessionHistory={vi.fn()}
      />,
    );

    const commands = Array.from(document.querySelectorAll('[data-qp-section="command"] .qp-chip-default')).map((el) => el.textContent?.trim());
    expect(commands).toEqual(expect.arrayContaining(['/compact', '/clear', '/model']));
    expect(commands).not.toContain('/thinking');
  });

  it('offers /model for DeepSeek Harness without unsupported compact/thinking controls', () => {
    render(
      <QuickInputPanel
        open
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onSend={vi.fn()}
        agentType="deepseek-harness"
        sessionName="session-dsh"
        data={{ history: [], sessionHistory: {}, commands: [], phrases: [] }}
        loaded
        onAddCommand={vi.fn()}
        onAddPhrase={vi.fn()}
        onRemoveCommand={vi.fn()}
        onRemovePhrase={vi.fn()}
        onRemoveHistory={vi.fn()}
        onRemoveSessionHistory={vi.fn()}
        onClearHistory={vi.fn()}
        onClearSessionHistory={vi.fn()}
      />,
    );

    // The empty model catalogue makes `/model <id>` the free-text entry point
    // for the daemon's DeepSeek Harness model plumbing.
    const commands = Array.from(document.querySelectorAll('[data-qp-section="command"] .qp-chip-default')).map((el) => el.textContent?.trim());
    expect(commands).toEqual(expect.arrayContaining(['/clear', '/model']));
    expect(commands).not.toContain('/compact');
    expect(commands).not.toContain('/thinking');
  });

  it('offers /model for Antigravity without unsupported compact/thinking controls', () => {
    render(
      <QuickInputPanel
        open
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onSend={vi.fn()}
        agentType={AGY_SDK_PROVIDER_ID}
        sessionName="session-agy"
        data={{ history: [], sessionHistory: {}, commands: [], phrases: [] }}
        loaded
        onAddCommand={vi.fn()}
        onAddPhrase={vi.fn()}
        onRemoveCommand={vi.fn()}
        onRemovePhrase={vi.fn()}
        onRemoveHistory={vi.fn()}
        onRemoveSessionHistory={vi.fn()}
        onClearHistory={vi.fn()}
        onClearSessionHistory={vi.fn()}
      />,
    );

    const commands = Array.from(document.querySelectorAll('[data-qp-section="command"] .qp-chip-default')).map((el) => el.textContent?.trim());
    expect(commands).toEqual(expect.arrayContaining(['/clear', '/model']));
    expect(commands).not.toContain('/compact');
    expect(commands).not.toContain('/thinking');
  });

  it('caps global and per-session history at 200 entries and prunes evicted timestamps', () => {
    expect(SESSION_HISTORY_MAX).toBe(200);
    expect(GLOBAL_HISTORY_MAX).toBe(200);
    let data: QuickData = { history: [], sessionHistory: {}, commands: [], phrases: [] };
    for (let i = 0; i < 205; i++) {
      data = recordHistoryEntry(data, `entry-${i}`, 'sess-a', 1_700_000_000_000 + i * 1000);
    }
    expect(data.history).toHaveLength(200);
    expect(data.history[0]).toBe('entry-204');
    expect(data.history[199]).toBe('entry-5');
    expect(data.sessionHistory['sess-a']).toHaveLength(200);
    expect(Object.keys(data.historyTimestamps ?? {})).toHaveLength(200);
    expect(data.historyTimestamps?.['entry-0']).toBeUndefined();
    expect(data.historyTimestamps?.['entry-204']).toBe(1_700_000_204_000);
    expect(Object.keys(data.sessionHistoryTimestamps?.['sess-a'] ?? {})).toHaveLength(200);
    expect(data.sessionHistoryTimestamps?.['sess-a']?.['entry-4']).toBeUndefined();

    // Re-sending an older entry moves it to front and updates its timestamp.
    data = recordHistoryEntry(data, 'entry-10', 'sess-a', 1_700_000_999_000);
    expect(data.history[0]).toBe('entry-10');
    expect(data.historyTimestamps?.['entry-10']).toBe(1_700_000_999_000);
    expect(data.sessionHistoryTimestamps?.['sess-a']?.['entry-10']).toBe(1_700_000_999_000);
  });

  it('formats same-year vs cross-year timestamps and renders last-sent date & time per scope without crashing on legacy items', () => {
    const now = new Date(2026, 10, 28, 12, 0, 0).getTime();
    const sameYearTs = new Date(2026, 10, 28, 4, 9, 5).getTime();
    const prevYearTs = new Date(2025, 11, 31, 23, 59, 12).getTime();

    expect(formatHistoryTimestamp(sameYearTs, now)).toEqual({ short: '11-28 04:09', full: '2026-11-28 04:09:05' });
    expect(formatHistoryTimestamp(prevYearTs, now)).toEqual({ short: '2025-12-31 23:59', full: '2025-12-31 23:59:12' });
    expect(formatHistoryTimestamp(undefined, now)).toBeNull();
    expect(formatHistoryTimestamp(0, now)).toBeNull();
    expect(formatHistoryTimestamp(Number.NaN, now)).toBeNull();

    const tsA = new Date(new Date().getFullYear(), 0, 15, 9, 30, 0).getTime();
    const tsB = new Date(new Date().getFullYear(), 0, 16, 18, 45, 0).getTime();
    const expectedA = formatHistoryTimestamp(tsA)!.short;
    const expectedB = formatHistoryTimestamp(tsB)!.short;

    const data: QuickData = {
      history: ['shared', 'legacy-no-ts'],
      sessionHistory: {
        'session-a': ['shared', 'legacy-no-ts'],
        'session-b': ['shared'],
      },
      historyTimestamps: { shared: tsB },
      sessionHistoryTimestamps: {
        'session-a': { shared: tsA },
        'session-b': { shared: tsB },
      },
      commands: [],
      phrases: [],
    };

    expect(getHistoryTimestamp(data, 'shared', 'session', 'session-a')).toBe(tsA);
    expect(getHistoryTimestamp(data, 'shared', 'global', 'session-a')).toBe(tsB);

    render(
      <QuickInputPanel
        open
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onSend={vi.fn()}
        agentType="codex-sdk"
        sessionName="session-a"
        data={data}
        loaded
        onAddCommand={vi.fn()}
        onAddPhrase={vi.fn()}
        onRemoveCommand={vi.fn()}
        onRemovePhrase={vi.fn()}
        onRemoveHistory={vi.fn()}
        onRemoveSessionHistory={vi.fn()}
        onClearHistory={vi.fn()}
        onClearSessionHistory={vi.fn()}
      />,
    );

    const rowsSession = Array.from(document.querySelectorAll('.qp-item-history'));
    expect(rowsSession).toHaveLength(2);
    expect(rowsSession[0].querySelector('.qp-item-time')?.textContent).toBe(expectedA);
    expect(rowsSession[1].querySelector('.qp-item-time')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    const rowsGlobal = Array.from(document.querySelectorAll('.qp-item-history'));
    expect(rowsGlobal[0].querySelector('.qp-item-time')?.textContent).toBe(expectedB);
  });

  it('filters history with search input and paginates beyond 50 items up to 200', () => {
    const items = Array.from({ length: 120 }, (_, i) => (i === 115 ? 'needle target command' : `hist item ${i + 1}`));
    render(
      <QuickInputPanel
        open
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onSend={vi.fn()}
        agentType="codex-sdk"
        sessionName="session-a"
        data={{ history: items, sessionHistory: { 'session-a': items }, commands: [], phrases: [] }}
        loaded
        onAddCommand={vi.fn()}
        onAddPhrase={vi.fn()}
        onRemoveCommand={vi.fn()}
        onRemovePhrase={vi.fn()}
        onRemoveHistory={vi.fn()}
        onRemoveSessionHistory={vi.fn()}
        onClearHistory={vi.fn()}
        onClearSessionHistory={vi.fn()}
      />,
    );

    expect(document.querySelector('.qp-page-info')?.textContent).toBe('1 / 12');
    expect(document.querySelector('.qp-history-header .qp-section-count')?.textContent).toBe('120/200');

    const filterInput = document.querySelector('.qp-history-search-input') as HTMLInputElement;
    fireEvent.input(filterInput, { target: { value: 'needle' } });
    expect(screen.getByText('needle target command')).toBeDefined();
    expect(document.querySelector('.qp-page-info')).toBeNull();
    expect(document.querySelector('.qp-history-header .qp-section-count')?.textContent).toBe('1/120');

    fireEvent.input(filterInput, { target: { value: 'no-such-match-xyz' } });
    expect(screen.getByText('No matching history')).toBeDefined();
  });
});

describe('useQuickData persistence guard', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
    localStorage.clear();
    mockExpectedUserId = null;
    mockApiBaseUrl = 'https://im.test';
    mockAuthIdentityEpoch = 1;
    mockAuthIdentityListeners.clear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    __resetQuickDataForTests();
    localStorage.clear();
    mockExpectedUserId = null;
    mockApiBaseUrl = 'https://im.test';
    mockAuthIdentityEpoch = 1;
    mockAuthIdentityListeners.clear();
    vi.useRealTimers();
    cleanup();
  });

  function Harness() {
    const quick = useQuickData();
    return (
      <div>
        <div data-testid="loaded">{String(quick.loaded)}</div>
        <div data-testid="history">{quick.data.history.join(',')}</div>
        <div data-testid="session-history">{(quick.data.sessionHistory.deck_proj_brain ?? []).join(',')}</div>
        <div data-testid="commands">{quick.data.commands.join(',')}</div>
        <div data-testid="phrases">{quick.data.phrases.join(',')}</div>
        <button onClick={() => quick.addCommand('/custom')}>add-command</button>
        <button onClick={() => quick.addPhrase('continue')}>add-phrase</button>
        <button onClick={() => quick.recordHistory('local history', 'deck_proj_brain')}>record-history</button>
        <button onClick={() => quick.removeCommand('/missing')}>remove-missing-command</button>
        <button onClick={() => quick.removePhrase('missing')}>remove-missing-phrase</button>
      </div>
    );
  }

  it('shares one GET across multiple hook consumers', async () => {
    apiFetchMock.mockResolvedValueOnce({ data: { history: [], sessionHistory: {}, commands: ['/server'], phrases: [] } });
    render(<><Harness /><Harness /></>);
    await waitFor(() => expect(screen.getAllByTestId('loaded').every((el) => el.textContent === 'true')).toBe(true));
    expect(apiFetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getAllByTestId('commands')[0].textContent).toBe('/server');
  });

  it('merges pre-hydration local mutations with server hydration', async () => {
    let resolveGet!: (value: unknown) => void;
    apiFetchMock.mockReturnValueOnce(new Promise((resolve) => { resolveGet = resolve; }));
    render(<Harness />);
    fireEvent.click(screen.getByText('add-command'));
    fireEvent.click(screen.getByText('record-history'));
    await act(async () => {
      resolveGet({
        data: {
          history: ['server history'],
          sessionHistory: { deck_proj_brain: ['server session history'] },
          commands: ['/server'],
          phrases: [],
        },
      });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByTestId('commands').textContent).toContain('/server'));
    expect(screen.getByTestId('commands').textContent).toContain('/custom');
    expect(screen.getByTestId('history').textContent).toContain('local history');
    expect(screen.getByTestId('history').textContent).toContain('server history');
    expect(screen.getByTestId('session-history').textContent).toContain('local history');
    expect(screen.getByTestId('session-history').textContent).toContain('server session history');
  });

  it('normalizes partial quick-data responses to empty defaults', async () => {
    apiFetchMock.mockResolvedValueOnce({ data: { commands: ['/server'] } });
    render(<Harness />);
    await waitFor(() => expect(screen.getByTestId('loaded').textContent).toBe('true'));
    expect(screen.getByTestId('commands').textContent).toBe('/server');
    expect(screen.getByTestId('history').textContent).toBe('');
    expect(screen.getByTestId('session-history').textContent).toBe('');
    expect(screen.getByTestId('phrases').textContent).toBe('');
  });

  it('installs one visibility listener and performs one warm refresh for multiple consumers', async () => {
    const addSpy = vi.spyOn(document, 'addEventListener');
    let resolveRefresh!: (value: unknown) => void;
    apiFetchMock
      .mockResolvedValueOnce({ data: { history: [], sessionHistory: {}, commands: ['/old'], phrases: [] } })
      .mockReturnValueOnce(new Promise((resolve) => { resolveRefresh = resolve; }));

    render(<><Harness /><Harness /></>);
    await waitFor(() => expect(screen.getAllByTestId('commands')[0].textContent).toBe('/old'));
    expect(addSpy.mock.calls.filter((call) => call[0] === 'visibilitychange')).toHaveLength(1);

    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(screen.getAllByTestId('commands')[0].textContent).toBe('/old');
    expect(apiFetchMock).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveRefresh({ data: { history: [], sessionHistory: {}, commands: ['/new'], phrases: [] } });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getAllByTestId('commands')[0].textContent).toBe('/new'));
    addSpy.mockRestore();
  });

  it('does not fetch on visibility restore when no quick-data consumers are subscribed', async () => {
    apiFetchMock.mockResolvedValueOnce({ data: { history: [], sessionHistory: {}, commands: ['/old'], phrases: [] } });
    const view = render(<Harness />);
    await waitFor(() => expect(screen.getByTestId('commands').textContent).toBe('/old'));
    view.unmount();
    apiFetchMock.mockClear();

    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));

    expect(apiFetchMock).not.toHaveBeenCalled();
  });

  it('shares mutations across hook consumers', async () => {
    apiFetchMock.mockResolvedValueOnce({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] } });
    render(<><Harness /><Harness /></>);
    await waitFor(() => expect(screen.getAllByTestId('loaded').every((el) => el.textContent === 'true')).toBe(true));

    fireEvent.click(screen.getAllByText('add-command')[0]);
    fireEvent.click(screen.getAllByText('add-phrase')[0]);

    await waitFor(() => expect(screen.getAllByTestId('commands').every((el) => el.textContent === '/custom')).toBe(true));
    expect(screen.getAllByTestId('phrases').every((el) => el.textContent === 'continue')).toBe(true);
  });

  it('persists an added phrase after hydration through one debounced PUT', async () => {
    apiFetchMock.mockResolvedValueOnce({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] } });
    apiFetchMock.mockResolvedValueOnce({ ok: true });

    render(<Harness />);

    await waitFor(() => expect(screen.getByTestId('loaded').textContent).toBe('true'));
    fireEvent.click(screen.getByText('add-phrase'));
    await waitFor(() => expect(screen.getByTestId('phrases').textContent).toBe('continue'));
    vi.advanceTimersByTime(2000);
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(2));

    expect(apiFetchMock).toHaveBeenNthCalledWith(2, '/api/quick-data', {
      method: 'PUT',
      signal: expect.any(AbortSignal),
      body: JSON.stringify({
        data: {
          history: [],
          sessionHistory: {},
          commands: [],
          phrases: ['continue'],
        },
      }),
    });
  });

  it('does not schedule a PUT for no-op mutations', async () => {
    apiFetchMock.mockResolvedValueOnce({ data: { history: [], sessionHistory: {}, commands: ['/custom'], phrases: [] } });
    render(<Harness />);
    await waitFor(() => expect(screen.getByTestId('commands').textContent).toBe('/custom'));

    fireEvent.click(screen.getByText('add-command'));
    fireEvent.click(screen.getByText('remove-missing-command'));
    fireEvent.click(screen.getByText('remove-missing-phrase'));
    vi.advanceTimersByTime(2000);
    await Promise.resolve();

    expect(apiFetchMock).toHaveBeenCalledTimes(1);
  });

  it('clears debounced saves and singleton cache in the quick-data reset helper', async () => {
    apiFetchMock
      .mockResolvedValueOnce({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] } })
      .mockResolvedValueOnce({ data: { history: [], sessionHistory: {}, commands: ['/after-reset'], phrases: [] } });
    const view = render(<Harness />);
    await waitFor(() => expect(screen.getByTestId('loaded').textContent).toBe('true'));
    fireEvent.click(screen.getByText('add-command'));
    __resetQuickDataForTests();
    vi.advanceTimersByTime(2000);
    await Promise.resolve();
    expect(apiFetchMock).toHaveBeenCalledTimes(1);

    view.unmount();
    render(<Harness />);
    await waitFor(() => expect(screen.getByTestId('commands').textContent).toBe('/after-reset'));
    expect(apiFetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not PUT quick-data after the initial GET fails', async () => {
    apiFetchMock.mockRejectedValueOnce(new Error('network down'));

    render(<Harness />);

    await waitFor(() => expect(screen.getByTestId('loaded').textContent).toBe('true'));
    fireEvent.click(screen.getByText('add-command'));
    vi.advanceTimersByTime(2000);
    await Promise.resolve();

    expect(screen.getByTestId('commands').textContent).toBe('/custom');
    expect(apiFetchMock).toHaveBeenCalledTimes(1);
    expect(apiFetchMock).toHaveBeenCalledWith('/api/quick-data', { signal: expect.any(AbortSignal) });
  });

  it('still PUTs quick-data after a successful initial hydration', async () => {
    apiFetchMock.mockResolvedValueOnce({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] } });
    apiFetchMock.mockResolvedValueOnce({ ok: true });

    render(<Harness />);

    await waitFor(() => expect(screen.getByTestId('loaded').textContent).toBe('true'));
    fireEvent.click(screen.getByText('add-command'));
    vi.advanceTimersByTime(2000);
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(2));

    expect(apiFetchMock).toHaveBeenNthCalledWith(1, '/api/quick-data', { signal: expect.any(AbortSignal) });
    expect(apiFetchMock).toHaveBeenNthCalledWith(2, '/api/quick-data', {
      method: 'PUT',
      signal: expect.any(AbortSignal),
      body: JSON.stringify({
        data: {
          history: [],
          sessionHistory: {},
          commands: ['/custom'],
          phrases: [],
        },
      }),
    });
  });

  // Regression: a visibility-driven invalidate() that resolved before the
  // 2-second debounce fired used to overwrite the optimistic resource value
  // with stale server data, erasing the user's just-added phrase from the
  // UI. The pending-adds tracker re-layers unsaved additions onto every
  // server response so the phrase survives the refresh.
  it('preserves an optimistic phrase across a visibility-triggered refresh before the debounce fires', async () => {
    apiFetchMock.mockResolvedValueOnce({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] } });
    let resolveRefresh!: (value: unknown) => void;
    apiFetchMock.mockReturnValueOnce(new Promise((resolve) => { resolveRefresh = resolve; }));
    apiFetchMock.mockResolvedValueOnce({ ok: true });

    render(<Harness />);
    await waitFor(() => expect(screen.getByTestId('loaded').textContent).toBe('true'));

    // User adds a phrase — optimistic resource update + 2s debounced PUT scheduled.
    fireEvent.click(screen.getByText('add-phrase'));
    await waitFor(() => expect(screen.getByTestId('phrases').textContent).toBe('continue'));

    // Visibility refresh fires before the 2s debounce elapses.
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(apiFetchMock).toHaveBeenCalledTimes(2); // GET + invalidate-GET

    // Server returns its older snapshot (without the new phrase).
    await act(async () => {
      resolveRefresh({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] } });
      await Promise.resolve();
    });

    // Bug repro point: phrase must still be visible after the refresh.
    expect(screen.getByTestId('phrases').textContent).toBe('continue');

    // The debounced PUT eventually persists the phrase to the server.
    vi.advanceTimersByTime(2000);
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(3));
    expect(apiFetchMock).toHaveBeenNthCalledWith(3, '/api/quick-data', {
      method: 'PUT',
      signal: expect.any(AbortSignal),
      body: JSON.stringify({
        data: {
          history: [],
          sessionHistory: {},
          commands: [],
          phrases: ['continue'],
        },
      }),
    });
  });

  // Regression: closing the tab (or pagehide) inside the debounce window
  // used to drop the pending PUT entirely. The flush handler now fires the
  // save synchronously with fetch keepalive so the addition reaches the
  // server even if the user reloads or closes the tab immediately.
  it('flushes a pending save with keepalive on pagehide', async () => {
    apiFetchMock.mockResolvedValueOnce({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] } });
    apiFetchMock.mockResolvedValueOnce({ ok: true });

    render(<Harness />);
    await waitFor(() => expect(screen.getByTestId('loaded').textContent).toBe('true'));

    fireEvent.click(screen.getByText('add-phrase'));
    await waitFor(() => expect(screen.getByTestId('phrases').textContent).toBe('continue'));

    // Tab is hidden / closing — flush before the 2s debounce fires.
    window.dispatchEvent(new Event('pagehide'));
    await Promise.resolve();

    expect(apiFetchMock).toHaveBeenCalledTimes(2);
    expect(apiFetchMock).toHaveBeenNthCalledWith(2, '/api/quick-data', {
      method: 'PUT',
      signal: expect.any(AbortSignal),
      body: JSON.stringify({
        data: {
          history: [],
          sessionHistory: {},
          commands: [],
          phrases: ['continue'],
        },
      }),
      keepalive: true,
    });

    // The flush already cleared the debounce timer, so no second PUT.
    vi.advanceTimersByTime(2000);
    await Promise.resolve();
    expect(apiFetchMock).toHaveBeenCalledTimes(2);
  });

  it('merges historyTimestamps by newest epoch on hydration and prunes timestamps on remove/clear', async () => {
    let resolveGet!: (value: unknown) => void;
    apiFetchMock.mockReturnValueOnce(new Promise((resolve) => { resolveGet = resolve; }));
    apiFetchMock.mockResolvedValue({ ok: true });

    let latest!: ReturnType<typeof useQuickData>;
    function TsHarness() {
      latest = useQuickData();
      return <div data-testid="loaded">{String(latest.loaded)}</div>;
    }

    render(<TsHarness />);
    vi.setSystemTime(new Date(2026, 10, 28, 4, 30, 0));
    act(() => {
      latest.recordHistory('shared cmd', 'deck_proj_brain');
    });
    const localTs = new Date(2026, 10, 28, 4, 30, 0).getTime();

    await act(async () => {
      resolveGet({
        data: {
          history: ['shared cmd', 'older cmd'],
          sessionHistory: { deck_proj_brain: ['shared cmd', 'older cmd'] },
          historyTimestamps: { 'shared cmd': 1_700_000_000_000, 'older cmd': 1_699_999_000_000 },
          sessionHistoryTimestamps: { deck_proj_brain: { 'shared cmd': 1_700_000_000_000, 'older cmd': 1_699_999_000_000 } },
          commands: [],
          phrases: [],
        },
      });
      await Promise.resolve();
    });

    await waitFor(() => expect(screen.getByTestId('loaded').textContent).toBe('true'));
    expect(latest.data.historyTimestamps).toEqual({
      'shared cmd': localTs,
      'older cmd': 1_699_999_000_000,
    });
    expect(latest.data.sessionHistoryTimestamps?.deck_proj_brain).toEqual({
      'shared cmd': localTs,
      'older cmd': 1_699_999_000_000,
    });

    act(() => {
      latest.removeSessionHistory('deck_proj_brain', 'older cmd');
    });
    expect(latest.data.sessionHistoryTimestamps?.deck_proj_brain).toEqual({ 'shared cmd': localTs });

    act(() => {
      latest.removeHistory('shared cmd');
    });
    expect(latest.data.historyTimestamps).toEqual({ 'older cmd': 1_699_999_000_000 });

    act(() => {
      latest.clearSessionHistory('deck_proj_brain');
      latest.clearHistory();
    });
    expect(latest.data.historyTimestamps).toBeUndefined();
    expect(latest.data.sessionHistoryTimestamps).toBeUndefined();
  });

  it('keeps "All" capped at 200 items across two sessions and aligns "All" vs "This Session" delete/clear scopes', async () => {
    const items200 = Array.from({ length: 200 }, (_, i) => `global-${i}`);
    const data201: QuickData = {
      history: items200,
      sessionHistory: { 'sess-b': ['from-sess-b'] },
      historyTimestamps: Object.fromEntries(items200.map((k, i) => [k, 1_700_000_000_000 + (200 - i) * 1000])),
      sessionHistoryTimestamps: { 'sess-b': { 'from-sess-b': 1_700_000_000_000 } },
      commands: [],
      phrases: [],
    };
    const accountList = getAccountHistory(data201);
    expect(accountList).toHaveLength(200);

    // Interactive end-to-end delete/clear check through real useQuickData + QuickInputPanel:
    const tsA = 1_700_001_000_000;
    const tsB = 1_700_002_000_000;
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/quick-data') {
        return {
          data: {
            history: ['global-only'],
            sessionHistory: {
              'sess-a': ['a-only'],
              'sess-b': ['b-only'],
            },
            historyTimestamps: { 'global-only': 1_700_000_500_000 },
            sessionHistoryTimestamps: {
              'sess-a': { 'a-only': tsA },
              'sess-b': { 'b-only': tsB },
            },
            commands: [],
            phrases: [],
          },
        };
      }
      if (url === '/api/aliases') return { aliases: [] };
      return { ok: true };
    });

    function ScopedHarness({ sessionName }: { sessionName: string }) {
      const quick = useQuickData();
      return (
        <QuickInputPanel
          open
          onClose={vi.fn()}
          onSelect={vi.fn()}
          onSend={vi.fn()}
          agentType="codex-sdk"
          sessionName={sessionName}
          data={quick.data}
          loaded={quick.loaded}
          onAddCommand={quick.addCommand}
          onAddPhrase={quick.addPhrase}
          onRemoveCommand={quick.removeCommand}
          onRemovePhrase={quick.removePhrase}
          onRemoveHistory={quick.removeHistory}
          onRemoveSessionHistory={quick.removeSessionHistory}
          onClearHistory={quick.clearHistory}
          onClearSessionHistory={quick.clearSessionHistory}
        />
      );
    }

    render(<ScopedHarness sessionName="sess-a" />);
    await waitFor(() => expect(screen.getByText('a-only')).toBeDefined());

    // Clear "This Session" (sess-a) -> removes ONLY a-only, keeps b-only and global-only in "All".
    fireEvent.click(screen.getByRole('button', { name: 'Clear history' }));
    expect(screen.getByText('No session history')).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    expect(screen.getByText('b-only')).toBeDefined();
    expect(screen.getByText('global-only')).toBeDefined();

    // Deleting 'b-only' in "All" removes it from sessionHistory['sess-b'] too (not stuck visible).
    const rowB = screen.getByText('b-only').closest('.qp-item-history')!;
    fireEvent.click(rowB.querySelector('.qp-item-del')!);
    expect(screen.queryByText('b-only')).toBeNull();
    expect(screen.getByText('global-only')).toBeDefined();

    // Clearing in "All" removes every remaining item across both global and session histories.
    fireEvent.click(screen.getByRole('button', { name: 'Clear history' }));
    expect(screen.getByText('No history')).toBeDefined();
  });

  it('preserves timestamps for prototype-key history strings (__proto__, constructor, toString) across record, hydrate merge, and delete', () => {
    let data = recordHistoryEntry(
      { history: [], sessionHistory: {}, commands: [], phrases: [] },
      '__proto__',
      'audit',
      1234,
    );
    expect(Object.hasOwn(data.historyTimestamps!, '__proto__')).toBe(true);
    expect(getHistoryTimestamp(data, '__proto__', 'global')).toBe(1234);
    expect(getHistoryTimestamp(data, '__proto__', 'session', 'audit')).toBe(1234);
    expect(getHistoryTimestamp(data, 'constructor', 'global')).toBeUndefined();
    expect(getHistoryTimestamp(data, 'toString', 'session', 'audit')).toBeUndefined();

    data = recordHistoryEntry(data, 'constructor', 'audit', 2000);
    const serverSnapshot: QuickData = {
      history: ['__proto__', 'constructor'],
      sessionHistory: { audit: ['__proto__', 'constructor'] },
      historyTimestamps: Object.fromEntries([['__proto__', 5000], ['constructor', 1000]]),
      sessionHistoryTimestamps: {
        audit: Object.fromEntries([['__proto__', 900], ['constructor', 3000]]),
      },
      commands: [],
      phrases: [],
    };
    const merged = mergeQuickDataForHydration(serverSnapshot, data);
    expect(readOwnRecordValueSafe(merged.historyTimestamps, 'constructor')).toBe(2000);
    expect(getHistoryTimestamp(merged, '__proto__', 'global')).toBe(5000);
    expect(getHistoryTimestamp(merged, 'constructor', 'global')).toBe(3000);
    expect(getHistoryTimestamp(merged, '__proto__', 'session', 'audit')).toBe(1234);
    expect(getHistoryTimestamp(merged, 'constructor', 'session', 'audit')).toBe(3000);
  });

  function readOwnRecordValueSafe<V>(record: Record<string, V> | undefined, key: string): V | undefined {
    return record && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
  }

  function listPendingKeysForScope(scopeKey: string): string[] {
    const prefix = `imcodes.quick_data.pending:${encodeURIComponent(scopeKey)}:`;
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(prefix)) keys.push(k);
    }
    return keys;
  }

  it('persists a >64KB 200-entry snapshot across pagehide without keepalive failure and replays it to server on reload scoped by authoritative API account', async () => {
    setMockAuthIdentity('user-1', 'https://im.test');
    const initial200 = Array.from({ length: 200 }, (_, i) => `long-item-${i}-${'x'.repeat(240)}`);
    const serverData: QuickData = {
      history: initial200,
      sessionHistory: { deck_big: initial200 },
      historyTimestamps: Object.fromEntries(initial200.map((k, i) => [k, 1_700_000_000_000 + i])),
      sessionHistoryTimestamps: { deck_big: Object.fromEntries(initial200.map((k, i) => [k, 1_700_000_000_000 + i])) },
      commands: [],
      phrases: [],
    };

    // First load hydrates 200-item snapshot (~100KB+ JSON).
    apiFetchMock.mockResolvedValueOnce({ data: serverData });
    // PUT during pagehide fails/aborts (e.g. unload mid-flight).
    apiFetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    let quick!: ReturnType<typeof useQuickData>;
    function BigHarness() {
      quick = useQuickData();
      return <div data-testid="top-hist">{quick.data.history[0] ?? ''}</div>;
    }

    const view = render(<BigHarness />);
    await waitFor(() => expect(screen.getByTestId('top-hist').textContent).toBe(initial200[0]));

    // Send 201st entry immediately before unload; >60KB payload skips keepalive and retains pending backup.
    const sentTs = new Date(2026, 10, 28, 5, 12, 0).getTime();
    vi.setSystemTime(sentTs);
    act(() => {
      quick.recordHistory('fresh-201st-before-pagehide', 'deck_big');
    });
    expect(quick.data.history[0]).toBe('fresh-201st-before-pagehide');

    window.dispatchEvent(new Event('pagehide'));
    await Promise.resolve();
    expect(apiFetchMock).toHaveBeenCalledTimes(2);
    expect((apiFetchMock.mock.calls[1][1] as RequestInit).keepalive).toBeUndefined();
    expect(listPendingKeysForScope('https://im.test|user-1')).toHaveLength(1);

    // Account isolation: user-2 does NOT see user-1's unconfirmed backup.
    view.unmount();
    __simulateReloadForTests();
    setMockAuthIdentity('user-2', 'https://im.test');
    apiFetchMock.mockResolvedValueOnce({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] } });
    const viewUser2 = render(<BigHarness />);
    await waitFor(() => expect(quick.loaded).toBe(true));
    expect(quick.data.history).toEqual([]);
    viewUser2.unmount();

    // Switch back to user-1 and reload: server still returns old snapshot, but backup restores + replays PUT 200 and clears local backup.
    __simulateReloadForTests();
    setMockAuthIdentity('user-1', 'https://im.test');
    apiFetchMock.mockResolvedValueOnce({ data: serverData });
    apiFetchMock.mockResolvedValueOnce({ ok: true });

    render(<BigHarness />);
    await waitFor(() => expect(screen.getByTestId('top-hist').textContent).toBe('fresh-201st-before-pagehide'));
    expect(quick.data.history).toHaveLength(200);
    expect(quick.data.historyTimestamps?.['fresh-201st-before-pagehide']).toBe(sentTs);

    // Server confirmation PUT fires automatically on reload and deletes the pending localStorage key.
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(5));
    expect(apiFetchMock.mock.calls[4][0]).toBe('/api/quick-data');
    expect((apiFetchMock.mock.calls[4][1] as RequestInit).method).toBe('PUT');
    await waitFor(() => {
      expect(listPendingKeysForScope('https://im.test|user-1')).toEqual([]);
    });
  });

  it('replays failed deletes and clears (This Session, All single delete, All clear) without restoring deleted items or timestamps while preserving concurrent device additions', async () => {
    setMockAuthIdentity('user-1', 'https://im.test');
    let quick!: ReturnType<typeof useQuickData>;
    function ReplayHarness() {
      quick = useQuickData();
      return <div data-testid="loaded">{String(quick.loaded)}</div>;
    }

    const baseServer: QuickData = {
      history: ['shared-cmd', 'keep-cmd'],
      sessionHistory: { 'sess-a': ['shared-cmd', 'a-only'], 'sess-b': ['b-only'] },
      historyTimestamps: { 'shared-cmd': 1000, 'keep-cmd': 2000 },
      sessionHistoryTimestamps: {
        'sess-a': { 'shared-cmd': 1000, 'a-only': 1500 },
        'sess-b': { 'b-only': 2500 },
      },
      commands: [],
      phrases: [],
    };

    // 1. Clear "This Session" (sess-a) + 503 on pagehide -> reload (with concurrent Device B addition) keeps sess-a empty & timestamps pruned.
    apiFetchMock.mockResolvedValueOnce({ data: baseServer });
    apiFetchMock.mockRejectedValueOnce(new Error('503 Service Unavailable'));
    const view1 = render(<ReplayHarness />);
    await waitFor(() => expect(quick.loaded).toBe(true));

    act(() => { quick.clearSessionHistory('sess-a'); });
    window.dispatchEvent(new Event('pagehide'));
    await Promise.resolve();

    view1.unmount();
    __simulateReloadForTests();
    const serverWithDeviceB: QuickData = {
      ...baseServer,
      history: ['device-b-new', 'shared-cmd', 'keep-cmd'],
      sessionHistory: { ...baseServer.sessionHistory, 'sess-c': ['device-b-new'] },
      historyTimestamps: { ...baseServer.historyTimestamps, 'device-b-new': 5000 },
      sessionHistoryTimestamps: { ...baseServer.sessionHistoryTimestamps, 'sess-c': { 'device-b-new': 5000 } },
    };
    apiFetchMock.mockResolvedValueOnce({ data: serverWithDeviceB });
    apiFetchMock.mockResolvedValueOnce({ ok: true });

    const view1Reload = render(<ReplayHarness />);
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(4));
    expect(quick.data.sessionHistory['sess-a']).toEqual([]);
    expect(quick.data.sessionHistoryTimestamps?.['sess-a']).toBeUndefined();
    expect(quick.data.history).toEqual(['device-b-new', 'keep-cmd', 'shared-cmd']);
    expect(quick.data.sessionHistory['sess-c']).toEqual(['device-b-new']);
    const put1 = JSON.parse((apiFetchMock.mock.calls[3][1] as RequestInit).body as string).data as QuickData;
    expect(put1.sessionHistory['sess-a']).toEqual([]);
    expect(put1.sessionHistoryTimestamps?.['sess-a']).toBeUndefined();
    expect(put1.history).toContain('device-b-new');
    view1Reload.unmount();

    // 2. Single "All" delete ('shared-cmd') + 503 on pagehide -> reload does NOT revive 'shared-cmd' or its timestamps.
    __resetQuickDataForTests();
    apiFetchMock.mockReset();
    apiFetchMock.mockResolvedValueOnce({ data: baseServer });
    apiFetchMock.mockRejectedValueOnce(new Error('503 Service Unavailable'));
    const view2 = render(<ReplayHarness />);
    await waitFor(() => expect(quick.loaded).toBe(true));

    act(() => { quick.removeHistory('shared-cmd'); });
    window.dispatchEvent(new Event('pagehide'));
    await Promise.resolve();

    view2.unmount();
    __simulateReloadForTests();
    apiFetchMock.mockResolvedValueOnce({ data: baseServer });
    apiFetchMock.mockResolvedValueOnce({ ok: true });
    const view2Reload = render(<ReplayHarness />);
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(4));
    expect(quick.data.history).toEqual(['keep-cmd']);
    expect(quick.data.historyTimestamps).toEqual({ 'keep-cmd': 2000 });
    expect(quick.data.sessionHistory['sess-a']).toEqual(['a-only']);
    expect(quick.data.sessionHistoryTimestamps?.['sess-a']).toEqual({ 'a-only': 1500 });
    const put2 = JSON.parse((apiFetchMock.mock.calls[3][1] as RequestInit).body as string).data as QuickData;
    expect(put2.history).toEqual(['keep-cmd']);
    expect(put2.historyTimestamps).toEqual({ 'keep-cmd': 2000 });
    view2Reload.unmount();

    // 3. Clear "All" + 503 on pagehide -> reload removes all prior records & timestamps while keeping concurrent Device B additions.
    __resetQuickDataForTests();
    apiFetchMock.mockReset();
    apiFetchMock.mockResolvedValueOnce({ data: baseServer });
    apiFetchMock.mockRejectedValueOnce(new Error('503 Service Unavailable'));
    const view3 = render(<ReplayHarness />);
    await waitFor(() => expect(quick.loaded).toBe(true));

    act(() => { quick.clearHistory(); });
    window.dispatchEvent(new Event('pagehide'));
    await Promise.resolve();

    view3.unmount();
    __simulateReloadForTests();
    apiFetchMock.mockResolvedValueOnce({ data: serverWithDeviceB });
    apiFetchMock.mockResolvedValueOnce({ ok: true });
    render(<ReplayHarness />);
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(4));
    expect(quick.data.history).toEqual(['device-b-new']);
    expect(quick.data.historyTimestamps).toEqual({ 'device-b-new': 5000 });
    expect(quick.data.sessionHistory['sess-a']).toEqual([]);
    expect(quick.data.sessionHistory['sess-b']).toEqual([]);
    expect(quick.data.sessionHistory['sess-c']).toEqual(['device-b-new']);
    expect(quick.data.sessionHistoryTimestamps).toEqual({ 'sess-c': { 'device-b-new': 5000 } });
    const put3 = JSON.parse((apiFetchMock.mock.calls[3][1] as RequestInit).body as string).data as QuickData;
    expect(put3.history).toEqual(['device-b-new']);
    expect(put3.historyTimestamps).toEqual({ 'device-b-new': 5000 });
  });

  it('isolates same-origin two-tab login changes, rejects shared anon fallback when identity is unknown, and ignores stale async completions', async () => {
    let quick!: ReturnType<typeof useQuickData>;
    function AuthHarness() {
      quick = useQuickData();
      return <div data-testid="hist">{quick.data.history.join(',')}</div>;
    }

    // 1. Unknown identity (expectedUserId === null) must never write to any shared 'anon' key.
    apiFetchMock.mockResolvedValueOnce({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] } });
    apiFetchMock.mockRejectedValueOnce(new Error('offline'));
    const anonView = render(<AuthHarness />);
    await waitFor(() => expect(quick.loaded).toBe(true));
    act(() => { quick.recordHistory('anon-secret', 's0'); });
    window.dispatchEvent(new Event('pagehide'));
    await Promise.resolve();
    expect(localStorage.length).toBe(0);
    anonView.unmount();

    // 2. Two-tab same-origin scenario: Tab A loads as user-A; Tab B overwrites shared localStorage.rcc_auth to user-B.
    __resetQuickDataForTests();
    apiFetchMock.mockReset();
    setMockAuthIdentity('user-A', 'https://im.test');
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-A', baseUrl: 'https://im.test' }));
    apiFetchMock.mockResolvedValueOnce({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] } });
    apiFetchMock.mockRejectedValueOnce(new Error('expected_user_id_mismatch'));

    const tabAView = render(<AuthHarness />);
    await waitFor(() => expect(quick.loaded).toBe(true));

    // Tab B logs in on the same origin, overwriting shared localStorage rcc_auth while Tab A's API identity remains user-A.
    localStorage.setItem('rcc_auth', JSON.stringify({ userId: 'user-B', baseUrl: 'https://im.test' }));
    act(() => { quick.recordHistory('user-A-private-secret', 'sess-a'); });

    // Debounced backup and pagehide PUT fail under identity guard; pending backup stays ONLY in user-A's namespace.
    window.dispatchEvent(new Event('pagehide'));
    await Promise.resolve();
    expect(listPendingKeysForScope('https://im.test|user-A')).toHaveLength(1);
    expect(listPendingKeysForScope('https://im.test|user-B')).toEqual([]);
    for (let i = 0; i < localStorage.length; i++) {
      expect(localStorage.key(i)).not.toContain('anon');
    }

    // Tab B opens cleanly as user-B: sees empty server state, NEVER reads user-A's backup, and sends NO PUT.
    tabAView.unmount();
    __simulateReloadForTests();
    apiFetchMock.mockReset();
    setMockAuthIdentity('user-B', 'https://im.test');
    apiFetchMock.mockResolvedValueOnce({ data: { history: ['b-own'], sessionHistory: {}, commands: [], phrases: [] } });
    const tabBView = render(<AuthHarness />);
    await waitFor(() => expect(screen.getByTestId('hist').textContent).toBe('b-own'));
    expect(apiFetchMock).toHaveBeenCalledTimes(1); // Only GET, no PUT carrying user-A data!

    // 3. Stale in-flight async PUT from user-A resolving after switching to user-B must not wipe user-B's pending write.
    tabBView.unmount();
    __resetQuickDataForTests();
    apiFetchMock.mockReset();
    setMockAuthIdentity('user-A', 'https://im.test');
    let resolveInFlightPut!: (val: unknown) => void;
    apiFetchMock
      .mockResolvedValueOnce({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] } })
      .mockReturnValueOnce(new Promise((resolve) => { resolveInFlightPut = resolve; }))
      .mockResolvedValueOnce({ data: { history: ['b-initial'], sessionHistory: {}, commands: [], phrases: [] } })
      .mockRejectedValueOnce(new Error('503'));

    const switchView = render(<AuthHarness />);
    await waitFor(() => expect(quick.loaded).toBe(true));
    act(() => { quick.recordHistory('a-inflight', 's1'); });
    vi.advanceTimersByTime(2000);
    expect(apiFetchMock).toHaveBeenCalledTimes(2); // GET + in-flight PUT for user-A

    // Switch authoritative identity to user-B while user-A's PUT is still in flight, then write pending backup for user-B.
    act(() => { setMockAuthIdentity('user-B', 'https://im.test'); });
    await waitFor(() => expect(screen.getByTestId('hist').textContent).toBe('b-initial'));
    act(() => { quick.recordHistory('b-pending', 's2'); });
    expect(listPendingKeysForScope('https://im.test|user-B')).toHaveLength(1);

    // User-A's old PUT now resolves — must NOT touch user-B's UI or user-B's pending backup!
    await act(async () => {
      resolveInFlightPut({ ok: true });
      await Promise.resolve();
    });
    expect(screen.getByTestId('hist').textContent).toBe('b-pending,b-initial');
    expect(listPendingKeysForScope('https://im.test|user-B')).toHaveLength(1);
    switchView.unmount();
  });

  it('does not revive baseline entry X deleted by another device when local device only added A, keeping both A and B and clearing X timestamps', async () => {
    setMockAuthIdentity('user-1', 'https://im.test/tenant-a');
    let quick!: ReturnType<typeof useQuickData>;
    function ThreeWayHarness() {
      quick = useQuickData();
      return <div data-testid="hist">{quick.data.history.join(',')}</div>;
    }

    const baselineData: QuickData = {
      history: ['X'],
      sessionHistory: { s1: ['X'] },
      historyTimestamps: { X: 1000 },
      sessionHistoryTimestamps: { s1: { X: 1000 } },
      commands: [],
      phrases: [],
    };
    apiFetchMock.mockResolvedValueOnce({ data: baselineData });
    apiFetchMock.mockRejectedValueOnce(new Error('offline'));
    const view = render(<ThreeWayHarness />);
    await waitFor(() => expect(quick.loaded).toBe(true));

    // Local device only adds A (unmodified X remains in local state with ts 1000).
    vi.setSystemTime(2000);
    act(() => { quick.recordHistory('A', 's1'); });
    window.dispatchEvent(new Event('pagehide'));
    await Promise.resolve();
    view.unmount();

    // Another device concurrently deleted X and added B (ts 3000) in both global & s1.
    __simulateReloadForTests();
    const serverAfterOtherDevice: QuickData = {
      history: ['B'],
      sessionHistory: { s1: ['B'] },
      historyTimestamps: { B: 3000 },
      sessionHistoryTimestamps: { s1: { B: 3000 } },
      commands: [],
      phrases: [],
    };
    apiFetchMock.mockResolvedValueOnce({ data: serverAfterOtherDevice });
    apiFetchMock.mockResolvedValueOnce({ ok: true });

    render(<ThreeWayHarness />);
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(4));
    expect(quick.data.history).toEqual(['B', 'A']);
    expect(quick.data.history).not.toContain('X');
    expect(quick.data.historyTimestamps).toEqual({ B: 3000, A: 2000 });
    expect(readOwnRecordValueSafe(quick.data.historyTimestamps, 'X')).toBeUndefined();
    expect(quick.data.sessionHistory.s1).toEqual(['B', 'A']);
    expect(quick.data.sessionHistoryTimestamps?.s1).toEqual({ B: 3000, A: 2000 });
    expect(readOwnRecordValueSafe(quick.data.sessionHistoryTimestamps?.s1, 'X')).toBeUndefined();
  });

  it('prevents same-account concurrent tabs with identical saveRevision=1 from deleting each other pending backups on out-of-order responses and isolates same-origin distinct base paths', async () => {
    setMockAuthIdentity('user-1', 'https://host.test/tenant-a');
    let quick!: ReturnType<typeof useQuickData>;
    function ConcurrentTabHarness() {
      quick = useQuickData();
      return <div data-testid="hist">{quick.data.history.join(',')}</div>;
    }

    // Tab 1 (clientId='tab-1') starts PUT revision=1 which suspends in-flight.
    __simulateReloadForTests({ clientId: 'tab-1' });
    let resolveTab1Put!: (v: unknown) => void;
    apiFetchMock
      .mockResolvedValueOnce({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] } })
      .mockReturnValueOnce(new Promise((resolve) => { resolveTab1Put = resolve; }));

    const tab1View = render(<ConcurrentTabHarness />);
    await waitFor(() => expect(quick.loaded).toBe(true));
    vi.setSystemTime(1000);
    act(() => { quick.recordHistory('tab-1', 's1'); });
    window.dispatchEvent(new Event('pagehide'));
    await Promise.resolve();
    expect(listPendingKeysForScope('https://host.test/tenant-a|user-1')).toHaveLength(1);
    tab1View.unmount();

    // Verify same-origin distinct service path /tenant-b sees NONE of /tenant-a's pending backup.
    tab1View.unmount();
    __simulateReloadForTests({ clientId: 'tab-tenant-b' });
    setMockAuthIdentity('user-1', 'https://host.test/tenant-b');
    apiFetchMock.mockResolvedValueOnce({ data: { history: ['b-tenant'], sessionHistory: {}, commands: [], phrases: [] } });
    const tenantBView = render(<ConcurrentTabHarness />);
    await waitFor(() => expect(screen.getByTestId('hist').textContent).toBe('b-tenant'));
    expect(listPendingKeysForScope('https://host.test/tenant-a|user-1')).toHaveLength(1);
    expect(listPendingKeysForScope('https://host.test/tenant-b|user-1')).toEqual([]);
    tenantBView.unmount();

    // Now test concurrent out-of-order same-account tabs (both at saveRevision=1):
    // Tab 1 PUT is suspended in-flight while Tab 2 fails PUT at saveRevision=1 ->
    // Tab 1 resolves late 200 OK -> Tab 2 slot MUST stay intact -> Tab 3 reload recovers BOTH!
    __resetQuickDataForTests();
    apiFetchMock.mockReset();
    setMockAuthIdentity('user-1', 'https://host.test/tenant-a');
    __simulateReloadForTests({ clientId: 'tab-1' });
    apiFetchMock
      .mockResolvedValueOnce({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] } })
      .mockReturnValueOnce(new Promise((resolve) => { resolveTab1Put = resolve; }));
    const tab1Live = render(<ConcurrentTabHarness />);
    await waitFor(() => expect(quick.loaded).toBe(true));
    vi.setSystemTime(1000);
    act(() => { quick.recordHistory('tab-1', 's1'); });
    window.dispatchEvent(new Event('pagehide'));
    await Promise.resolve();

    // Meanwhile Tab 2 (distinct tab slot) wrote & failed PUT at revision=1 for 'tab-2'.
    const scopeKey = 'https://host.test/tenant-a|user-1';
    const tab2Key = `imcodes.quick_data.pending:${encodeURIComponent(scopeKey)}:tab-2`;
    localStorage.setItem(tab2Key, JSON.stringify({
      v: 3,
      entryId: 'tab-2:1',
      clientId: 'tab-2',
      scopeKey,
      updatedAt: 2000,
      baseline: { history: [], sessionHistory: {}, commands: [], phrases: [] },
      target: {
        history: ['tab-2'],
        sessionHistory: { s1: ['tab-2'] },
        historyTimestamps: { 'tab-2': 2000 },
        sessionHistoryTimestamps: { s1: { 'tab-2': 2000 } },
        commands: [],
        phrases: [],
      },
    }));

    // Now Tab 1's delayed PUT resolves 200 OK — MUST delete ONLY Tab 1's slot, NEVER Tab 2's slot!
    await act(async () => {
      resolveTab1Put({ ok: true });
      await Promise.resolve();
    });
    expect(localStorage.getItem(tab2Key)).not.toBeNull();
    expect(listPendingKeysForScope(scopeKey)).toHaveLength(1);
    tab1Live.unmount();

    // Reopen Tab 3: server has ['tab-1'], consolidated replay recovers ['tab-2'] from preserved Tab 2 slot -> BOTH present!
    __simulateReloadForTests({ clientId: 'tab-3' });
    apiFetchMock
      .mockResolvedValueOnce({
        data: {
          history: ['tab-1'],
          sessionHistory: { s1: ['tab-1'] },
          historyTimestamps: { 'tab-1': 1000 },
          sessionHistoryTimestamps: { s1: { 'tab-1': 1000 } },
          commands: [],
          phrases: [],
        },
      })
      .mockResolvedValueOnce({ ok: true });
    render(<ConcurrentTabHarness />);
    await waitFor(() => expect(screen.getByTestId('hist').textContent).toBe('tab-2,tab-1'));
    await waitFor(() => expect(listPendingKeysForScope(scopeKey)).toEqual([]));
  });

  it('prevents delayed stale-version PUT B from overwriting committed [B, A] replay and preserves both entries and timestamps after 409 rebase', async () => {
    setMockAuthIdentity('user-1', 'https://host.test/app');
    let quick!: ReturnType<typeof useQuickData>;
    function CasHarness() {
      quick = useQuickData();
      return <div data-testid="hist">{quick.data.history.join(',')}</div>;
    }

    // Simulated atomic CAS server store: rejects stale expectedVersion with 409 + { error, data, version }.
    const emptyData: QuickData = { history: [], sessionHistory: {}, commands: [], phrases: [] };
    let serverSnapshot: QuickData = emptyData;
    let serverVersion = 'v1:0';
    let nextVer = 1;
    let suspendNextPutResolve: ((res: unknown) => void) | null = null;

    const installCasMock = (options?: { suspendPut?: boolean }) => {
      apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url === '/api/quick-data' && (!init?.method || init.method === 'GET')) {
          return { data: serverSnapshot, version: serverVersion };
        }
        if (url === '/api/quick-data' && init?.method === 'PUT') {
          const parsedBody = JSON.parse(String(init.body)) as { data: QuickData; expectedVersion?: string };
          const commit = () => {
            if (parsedBody.expectedVersion && parsedBody.expectedVersion !== serverVersion) {
              const err = new Error('API 409: version_conflict') as Error & { status: number; body: string };
              err.status = 409;
              err.body = JSON.stringify({ error: 'version_conflict', data: serverSnapshot, version: serverVersion });
              throw err;
            }
            serverSnapshot = parsedBody.data;
            serverVersion = `v1:${++nextVer}`;
            return { ok: true, version: serverVersion };
          };
          if (options?.suspendPut) {
            options.suspendPut = false;
            return await new Promise((resolve, reject) => {
              suspendNextPutResolve = () => {
                try {
                  resolve(commit());
                } catch (e) {
                  reject(e);
                }
              };
            });
          }
          return commit();
        }
        return { ok: true };
      });
    };

    // Tab A adds A -> offline -> slot stays in localStorage.
    __simulateReloadForTests({ clientId: 'tab-a' });
    apiFetchMock
      .mockResolvedValueOnce({ data: serverSnapshot, version: serverVersion })
      .mockRejectedValueOnce(new Error('offline'));
    const viewA = render(<CasHarness />);
    await waitFor(() => expect(quick.loaded).toBe(true));
    vi.setSystemTime(1000);
    act(() => { quick.recordHistory('A', 's1'); });
    window.dispatchEvent(new Event('pagehide'));
    await Promise.resolve();
    viewA.unmount();

    // Inject Tab B's pending slot alongside Tab A's slot as if Tab B also started from v1:0,
    // fired PUT(expectedVersion='v1:0', data=[B]) which is suspended mid-flight!
    const scopeKey = 'https://host.test/app|user-1';
    localStorage.setItem(`imcodes.quick_data.pending:${encodeURIComponent(scopeKey)}:tab-b`, JSON.stringify({
      v: 3,
      entryId: 'tab-b:1',
      clientId: 'tab-b',
      scopeKey,
      updatedAt: 2000,
      baseline: emptyData,
      target: {
        history: ['B'],
        sessionHistory: { s1: ['B'] },
        historyTimestamps: { B: 2000 },
        sessionHistoryTimestamps: { s1: { B: 2000 } },
        commands: [],
        phrases: [],
      },
    }));

    // Tab C opens, consolidates [B, A], sends PUT expectedVersion='v1:0' -> commits [B, A] at 'v1:2', clears BOTH slots!
    __simulateReloadForTests({ clientId: 'tab-c' });
    installCasMock();
    const viewC = render(<CasHarness />);
    await waitFor(() => expect(screen.getByTestId('hist').textContent).toBe('B,A'));
    await waitFor(() => expect(listPendingKeysForScope(scopeKey)).toEqual([]));
    expect(serverSnapshot.history).toEqual(['B', 'A']);
    expect(serverSnapshot.historyTimestamps).toEqual({ B: 2000, A: 1000 });
    expect(serverVersion).toBe('v1:2');
    viewC.unmount();

    // Now test the exact delayed-B PUT scenario: suppose a client holding stale expectedVersion='v1:0' and only ['B']
    // finally delivers its delayed PUT after [B, A] already landed at 'v1:2':
    __simulateReloadForTests({ clientId: 'tab-b-delayed' });
    apiFetchMock.mockReset();
    apiFetchMock.mockResolvedValueOnce({ data: emptyData, version: 'v1:0' });
    const delayedView = render(<CasHarness />);
    await waitFor(() => expect(quick.loaded).toBe(true));

    vi.setSystemTime(2000);
    act(() => { quick.recordHistory('B', 's1'); });
    installCasMock({ suspendPut: true });
    vi.advanceTimersByTime(2000); // fires Tab B's PUT with expectedVersion='v1:0' -> suspended before server commit!
    await waitFor(() => expect(typeof suspendNextPutResolve).toBe('function'));

    // While Tab B's PUT is suspended, server already advanced to [B, A] at v1:2 (from Tab C replay).
    // Now Tab B's stale PUT finally reaches server: gets 409 conflict, rebases onto [B, A], retries at v1:2 -> succeeds keeping BOTH B and A!
    await act(async () => {
      suspendNextPutResolve?.(undefined);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(serverSnapshot.history).toEqual(['B', 'A']));
    expect(serverSnapshot.historyTimestamps).toEqual({ B: 2000, A: 1000 });
    expect(serverSnapshot.sessionHistory.s1).toEqual(['B', 'A']);
    expect(serverSnapshot.sessionHistoryTimestamps?.s1).toEqual({ B: 2000, A: 1000 });
    delayedView.unmount();

    // Tab D reopens from clean server -> still sees both B and A with original timestamps!
    __resetQuickDataForTests();
    apiFetchMock.mockReset();
    installCasMock();
    render(<CasHarness />);
    await waitFor(() => expect(screen.getByTestId('hist').textContent).toBe('B,A'));
    expect(quick.data.historyTimestamps).toEqual({ B: 2000, A: 1000 });
    expect(quick.data.sessionHistoryTimestamps?.s1).toEqual({ B: 2000, A: 1000 });
  });

  it('rebases pending debounce tuple atomically on visibilitychange refresh before immediate pagehide so concurrent B/v1 is not overwritten', async () => {
    setMockAuthIdentity('user-1', 'https://host.test/app');
    let quick!: ReturnType<typeof useQuickData>;
    function VisibilityPagehideHarness() {
      quick = useQuickData();
      return <div data-testid="hist">{quick.data.history.join(',')}</div>;
    }

    let serverSnapshot: QuickData = { history: [], sessionHistory: {}, commands: [], phrases: [] };
    let serverVersion = 'v1:0';
    let getCount = 0;

    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/quick-data' && (!init?.method || init.method === 'GET')) {
        getCount += 1;
        if (getCount === 2) {
          // Concurrent device committed B at v1:1 before visibilitychange GET ran.
          serverSnapshot = {
            history: ['B'],
            sessionHistory: { s1: ['B'] },
            historyTimestamps: { B: 3000 },
            sessionHistoryTimestamps: { s1: { B: 3000 } },
            commands: [],
            phrases: [],
          };
          serverVersion = 'v1:1';
        }
        return { data: serverSnapshot, version: serverVersion };
      }
      if (url === '/api/quick-data' && init?.method === 'PUT') {
        const parsed = JSON.parse(String(init.body)) as { data: QuickData; expectedVersion?: string };
        expect(parsed.expectedVersion).toBe('v1:1');
        if (parsed.expectedVersion !== serverVersion) {
          const err = new Error('API 409: version_conflict') as Error & { status: number; body: string };
          err.status = 409;
          err.body = JSON.stringify({ error: 'version_conflict', data: serverSnapshot, version: serverVersion });
          throw err;
        }
        serverSnapshot = parsed.data;
        serverVersion = 'v1:2';
        return { ok: true, version: serverVersion };
      }
      return { ok: true };
    });

    const view = render(<VisibilityPagehideHarness />);
    await waitFor(() => expect(quick.loaded).toBe(true));

    // User adds A within 2s debounce window (bound initially to v1:0).
    vi.setSystemTime(2000);
    act(() => { quick.recordHistory('A', 's1'); });
    expect(screen.getByTestId('hist').textContent).toBe('A');

    // Visibilitychange refreshes from server -> sees B/v1:1 and rebases pending tuple to [B, A] / v1:1.
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('hist').textContent).toBe('B,A');

    // Immediate pagehide flushes using the rebased tuple -> B and A + both timestamps are preserved!
    window.dispatchEvent(new Event('pagehide'));
    await waitFor(() => expect(serverVersion).toBe('v1:2'));
    expect(serverSnapshot.history).toEqual(['B', 'A']);
    expect(serverSnapshot.historyTimestamps).toEqual({ B: 3000, A: 2000 });
    expect(serverSnapshot.sessionHistory.s1).toEqual(['B', 'A']);
    expect(serverSnapshot.sessionHistoryTimestamps?.s1).toEqual({ B: 3000, A: 2000 });
    view.unmount();
  });

  it('publishes rebased state synchronously into live resource when a concurrent edit C happens mid-GET so subsequent edit D + pagehide preserve B and all timestamps', async () => {
    setMockAuthIdentity('user-1', 'https://host.test/app');
    let quick!: ReturnType<typeof useQuickData>;
    function MidFetchEditHarness() {
      quick = useQuickData();
      return <div data-testid="hist">{quick.data.history.join(',')}</div>;
    }

    let serverSnapshot: QuickData = { history: [], sessionHistory: {}, commands: [], phrases: [] };
    let serverVersion = 'v1:0';
    let getCount = 0;
    let resolveVisibilityGet!: (val: unknown) => void;

    apiFetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/api/quick-data' && (!init?.method || init.method === 'GET')) {
        getCount += 1;
        if (getCount === 1) {
          return Promise.resolve({ data: serverSnapshot, version: serverVersion });
        }
        return new Promise((resolve) => {
          resolveVisibilityGet = resolve;
        });
      }
      if (url === '/api/quick-data' && init?.method === 'PUT') {
        const parsed = JSON.parse(String(init.body)) as { data: QuickData; expectedVersion?: string };
        expect(parsed.expectedVersion).toBe('v1:1');
        if (parsed.expectedVersion !== serverVersion) {
          const err = new Error('API 409: version_conflict') as Error & { status: number; body: string };
          err.status = 409;
          err.body = JSON.stringify({ error: 'version_conflict', data: serverSnapshot, version: serverVersion });
          return Promise.reject(err);
        }
        serverSnapshot = parsed.data;
        serverVersion = 'v1:2';
        return Promise.resolve({ ok: true, version: serverVersion });
      }
      return Promise.resolve({ ok: true });
    });

    const view = render(<MidFetchEditHarness />);
    await waitFor(() => expect(quick.loaded).toBe(true));

    // User records A (ts=1000) in 2s debounce window (bound initially to v1:0).
    vi.setSystemTime(1000);
    act(() => { quick.recordHistory('A', 's1'); });
    expect(screen.getByTestId('hist').textContent).toBe('A');

    // Foreground visibility refresh GET starts and suspends mid-flight.
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => expect(typeof resolveVisibilityGet).toBe('function'));

    // While GET is still in flight, user records C (ts=1500), bumping shared resource mutationVersion.
    vi.setSystemTime(1500);
    act(() => { quick.recordHistory('C', 's1'); });
    expect(screen.getByTestId('hist').textContent).toBe('C,A');

    // Suspended GET now resolves returning B (ts=2000) / v1:1 committed by another device.
    serverSnapshot = {
      history: ['B'],
      sessionHistory: { s1: ['B'] },
      historyTimestamps: { B: 2000 },
      sessionHistoryTimestamps: { s1: { B: 2000 } },
      commands: [],
      phrases: [],
    };
    serverVersion = 'v1:1';
    await act(async () => {
      resolveVisibilityGet({ data: serverSnapshot, version: serverVersion });
      await Promise.resolve();
      await Promise.resolve();
    });

    // Live UI AND localStorage backup MUST BOTH include B (must NOT stay stuck at C,A)!
    expect(screen.getByTestId('hist').textContent).toBe('B,C,A');
    const [pendingKey] = listPendingKeysForScope('https://host.test/app|user-1');
    expect(pendingKey).toBeDefined();
    const pendingPayload = JSON.parse(localStorage.getItem(pendingKey!)!) as { target: QuickData };
    expect(pendingPayload.target.history).toEqual(['B', 'C', 'A']);

    // Next edit D (ts=3000) + immediate pagehide MUST include B, C, A, D + all timestamps!
    vi.setSystemTime(3000);
    act(() => { quick.recordHistory('D', 's1'); });
    expect(screen.getByTestId('hist').textContent).toBe('D,B,C,A');

    window.dispatchEvent(new Event('pagehide'));
    await waitFor(() => expect(serverVersion).toBe('v1:2'));
    expect(serverSnapshot.history).toEqual(['D', 'B', 'C', 'A']);
    expect(serverSnapshot.historyTimestamps).toEqual({ D: 3000, B: 2000, C: 1500, A: 1000 });
    expect(serverSnapshot.sessionHistory.s1).toEqual(['D', 'B', 'C', 'A']);
    expect(serverSnapshot.sessionHistoryTimestamps?.s1).toEqual({ D: 3000, B: 2000, C: 1500, A: 1000 });
    view.unmount();
  });

  it('syncs _pendingSaveTuple on superseded 409 conflict rebase so deleting remote entry B before pagehide removes B and its timestamps from server', async () => {
    setMockAuthIdentity('user-1', 'https://host.test/app');
    let quick!: ReturnType<typeof useQuickData>;
    function SupersededConflictDeleteHarness() {
      quick = useQuickData();
      return <div data-testid="hist">{quick.data.history.join(',')}</div>;
    }

    let serverSnapshot: QuickData = { history: [], sessionHistory: {}, commands: [], phrases: [] };
    let serverVersion = 'v1:0';
    let releaseFirstPut!: () => void;
    let firstPutSuspended = true;

    apiFetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/api/quick-data' && (!init?.method || init.method === 'GET')) {
        return Promise.resolve({ data: serverSnapshot, version: serverVersion });
      }
      if (url === '/api/quick-data' && init?.method === 'PUT') {
        const parsed = JSON.parse(String(init.body)) as { data: QuickData; expectedVersion?: string };
        const runPut = () => {
          if (parsed.expectedVersion !== serverVersion) {
            const err = new Error('API 409: version_conflict') as Error & { status: number; body: string };
            err.status = 409;
            err.body = JSON.stringify({ error: 'version_conflict', data: serverSnapshot, version: serverVersion });
            throw err;
          }
          serverSnapshot = parsed.data;
          serverVersion = `v1:${serverVersion === 'v1:1' ? 2 : 3}`;
          return { ok: true, version: serverVersion };
        };
        if (firstPutSuspended) {
          firstPutSuspended = false;
          return new Promise((resolve, reject) => {
            releaseFirstPut = () => {
              try {
                resolve(runPut());
              } catch (e) {
                reject(e);
              }
            };
          });
        }
        return Promise.resolve().then(runPut);
      }
      return Promise.resolve({ ok: true });
    });

    const view = render(<SupersededConflictDeleteHarness />);
    await waitFor(() => expect(quick.loaded).toBe(true));

    // Step 1: Add A (ts=1000) and trigger pagehide -> PUT #1 (expectedVersion='v1:0') suspends in-flight.
    vi.setSystemTime(1000);
    act(() => { quick.recordHistory('A', 's1'); });
    window.dispatchEvent(new Event('pagehide'));
    await waitFor(() => expect(typeof releaseFirstPut).toBe('function'));

    // Step 2: While PUT #1 is suspended, user adds C (ts=1500) -> creates active debounced _pendingSaveTuple.
    vi.setSystemTime(1500);
    act(() => { quick.recordHistory('C', 's1'); });
    expect(screen.getByTestId('hist').textContent).toBe('C,A');

    // Step 3: Meanwhile another device writes B (ts=2000) advancing server to v1:1; then suspended PUT #1 gets 409!
    serverSnapshot = {
      history: ['B'],
      sessionHistory: { s1: ['B'] },
      historyTimestamps: { B: 2000 },
      sessionHistoryTimestamps: { s1: { B: 2000 } },
      commands: [],
      phrases: [],
    };
    serverVersion = 'v1:1';
    await act(async () => {
      releaseFirstPut();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Live UI & active pending tuple both reflect rebased [B, C, A].
    expect(screen.getByTestId('hist').textContent).toBe('B,C,A');

    // Step 4: User deletes remote B from "All" and immediately triggers pagehide -> final PUT MUST send [C, A] with expectedVersion='v1:1' and clear B timestamps!
    act(() => { quick.removeHistory('B'); });
    expect(screen.getByTestId('hist').textContent).toBe('C,A');

    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(serverVersion).toBe('v1:2');
    expect(serverSnapshot.history).toEqual(['C', 'A']);
    expect(serverSnapshot.history).not.toContain('B');
    expect(readOwnRecordValueSafe(serverSnapshot.historyTimestamps, 'B')).toBeUndefined();
    expect(serverSnapshot.historyTimestamps).toEqual({ C: 1500, A: 1000 });
    expect(serverSnapshot.sessionHistory.s1).toEqual(['C', 'A']);
    expect(serverSnapshot.sessionHistory.s1).not.toContain('B');
    expect(readOwnRecordValueSafe(serverSnapshot.sessionHistoryTimestamps?.s1, 'B')).toBeUndefined();
    expect(serverSnapshot.sessionHistoryTimestamps?.s1).toEqual({ C: 1500, A: 1000 });
    view.unmount();
  });
});

describe('QuickInputPanel structured layout, manage toggle, and copy actions', () => {
  beforeEach(() => {
    localStorage.removeItem('imcodes:qp:builtin-commands-collapsed');
    localStorage.removeItem('imcodes:qp:builtin-phrases-collapsed');
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    localStorage.removeItem('imcodes:qp:builtin-commands-collapsed');
    localStorage.removeItem('imcodes:qp:builtin-phrases-collapsed');
  });

  function renderPanel(overrides: Partial<Parameters<typeof QuickInputPanel>[0]> = {}) {
    return render(
      <QuickInputPanel
        open
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onSend={vi.fn()}
        agentType="claude-code"
        sessionName="session-a"
        data={{ history: [], sessionHistory: {}, commands: [], phrases: [] }}
        loaded
        onAddCommand={vi.fn()}
        onAddPhrase={vi.fn()}
        onRemoveCommand={vi.fn()}
        onRemovePhrase={vi.fn()}
        onRemoveHistory={vi.fn()}
        onRemoveSessionHistory={vi.fn()}
        onClearHistory={vi.fn()}
        onClearSessionHistory={vi.fn()}
        {...overrides}
      />,
    );
  }

  it('prioritizes custom phrases and custom commands above built-in chips and omits empty custom blocks', () => {
    const emptyView = renderPanel();
    expect(document.querySelector('[data-qp-section="command"] .qp-subsection-custom')).toBeNull();
    expect(document.querySelector('[data-qp-section="phrase"] .qp-subsection-custom')).toBeNull();
    expect(document.querySelector('[data-qp-section="command"] .qp-manage-btn')).toBeNull();
    expect(document.querySelector('[data-qp-section="phrase"] .qp-manage-btn')).toBeNull();
    expect(document.querySelectorAll('[data-qp-section="phrase"] .qp-chip-default').length).toBeGreaterThan(0);
    emptyView.unmount();

    renderPanel({
      data: {
        history: [],
        sessionHistory: {},
        commands: ['./scripts/restart-daemon.sh restart'],
        phrases: ['汇报整体任务进度和时间估算'],
      },
    });

    const phraseSubsections = Array.from(document.querySelectorAll('[data-qp-section="phrase"] .qp-subsection'));
    expect(phraseSubsections).toHaveLength(2);
    expect(phraseSubsections[0]?.classList.contains('qp-subsection-custom')).toBe(true);
    expect(phraseSubsections[1]?.classList.contains('qp-subsection-builtin')).toBe(true);

    const cmdSubsections = Array.from(document.querySelectorAll('[data-qp-section="command"] .qp-subsection'));
    expect(cmdSubsections).toHaveLength(2);
    expect(cmdSubsections[0]?.classList.contains('qp-subsection-custom')).toBe(true);
    expect(cmdSubsections[1]?.classList.contains('qp-subsection-builtin')).toBe(true);
  });

  it('toggles Manage/Done mode cleanly, cancels inline edit on Done, and auto-exits when last item is deleted', () => {
    const onSend = vi.fn();
    const { rerender } = renderPanel({
      onSend,
      data: { history: [], sessionHistory: {}, commands: [], phrases: ['alpha phrase', 'beta phrase'] },
    });

    const phraseSection = () => document.querySelector('[data-qp-section="phrase"]')!;
    expect(phraseSection().querySelector('.qp-card-edit-btn')).toBeNull();
    expect(phraseSection().querySelector('.qp-card-del-btn')).toBeNull();

    const manageBtn = phraseSection().querySelector('.qp-manage-btn') as HTMLButtonElement;
    expect(manageBtn.textContent).toBe('Manage');
    expect(manageBtn.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(manageBtn);
    expect(manageBtn.textContent).toBe('Done');
    expect(manageBtn.getAttribute('aria-pressed')).toBe('true');
    expect(phraseSection().querySelectorAll('.qp-card-edit-btn')).toHaveLength(2);
    expect(phraseSection().querySelectorAll('.qp-card-del-btn')).toHaveLength(2);

    // Enter inline edit, then click Done -> cancels edit and hides management controls
    fireEvent.click(phraseSection().querySelector('.qp-card-edit-btn')!);
    expect(phraseSection().querySelector('.qp-edit-input')).not.toBeNull();
    fireEvent.click(manageBtn);
    expect(phraseSection().querySelector('.qp-edit-input')).toBeNull();
    expect(phraseSection().querySelector('.qp-card-edit-btn')).toBeNull();
    expect(manageBtn.textContent).toBe('Manage');

    // Re-enter manage mode, delete down to empty -> manage state auto-resets if custom phrases later reappear
    fireEvent.click(manageBtn);
    expect(manageBtn.getAttribute('aria-pressed')).toBe('true');
    rerender(
      <QuickInputPanel
        open
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onSend={onSend}
        agentType="claude-code"
        sessionName="session-a"
        data={{ history: [], sessionHistory: {}, commands: [], phrases: [] }}
        loaded
        onAddCommand={vi.fn()}
        onAddPhrase={vi.fn()}
        onRemoveCommand={vi.fn()}
        onRemovePhrase={vi.fn()}
        onRemoveHistory={vi.fn()}
        onRemoveSessionHistory={vi.fn()}
        onClearHistory={vi.fn()}
        onClearSessionHistory={vi.fn()}
      />,
    );
    expect(phraseSection().querySelector('.qp-manage-btn')).toBeNull();

    rerender(
      <QuickInputPanel
        open
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onSend={onSend}
        agentType="claude-code"
        sessionName="session-a"
        data={{ history: [], sessionHistory: {}, commands: [], phrases: ['gamma phrase'] }}
        loaded
        onAddCommand={vi.fn()}
        onAddPhrase={vi.fn()}
        onRemoveCommand={vi.fn()}
        onRemovePhrase={vi.fn()}
        onRemoveHistory={vi.fn()}
        onRemoveSessionHistory={vi.fn()}
        onClearHistory={vi.fn()}
        onClearSessionHistory={vi.fn()}
      />,
    );
    expect((phraseSection().querySelector('.qp-manage-btn') as HTMLButtonElement).getAttribute('aria-pressed')).toBe('false');
    expect(phraseSection().querySelector('.qp-card-edit-btn')).toBeNull();
    expect(onSend).not.toHaveBeenCalled();
  });

  it('copies exact full untruncated multiline phrase and command without sending or closing, with temporary ✓ feedback', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const longMultilinePhrase = `${'A'.repeat(120)}\nsecond line with /path/to/file --flag="x"`;
    const longCommand = `/run --long-flag=${'z'.repeat(95)}`;
    const onSend = vi.fn();
    const onSelect = vi.fn();
    const onClose = vi.fn();

    renderPanel({
      onSend,
      onSelect,
      onClose,
      data: {
        history: [],
        sessionHistory: {},
        commands: [longCommand],
        phrases: [longMultilinePhrase],
      },
    });

    const phraseCard = document.querySelector('[data-qp-section="phrase"] .qp-custom-card') as HTMLElement;
    const phraseTextBtn = phraseCard.querySelector('.qp-custom-card-text') as HTMLButtonElement;
    const phraseCopyBtn = phraseCard.querySelector('.qp-card-copy-btn') as HTMLButtonElement;
    expect(phraseTextBtn.getAttribute('title')).toBe(longMultilinePhrase);

    fireEvent.click(phraseCopyBtn);
    await act(async () => { await Promise.resolve(); });

    expect(writeText).toHaveBeenCalledWith(longMultilinePhrase);
    expect(phraseCopyBtn.classList.contains('is-copied')).toBe(true);
    expect(phraseCopyBtn.textContent).toBe('✓');
    expect(onSend).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    // Switching copy target before 1500ms moves ✓ feedback cleanly to command card
    const cmdCopyBtn = document.querySelector('[data-qp-section="command"] .qp-card-copy-btn') as HTMLButtonElement;
    fireEvent.click(cmdCopyBtn);
    await act(async () => { await Promise.resolve(); });

    expect(writeText).toHaveBeenCalledWith(longCommand);
    expect(cmdCopyBtn.classList.contains('is-copied')).toBe(true);
    expect(phraseCopyBtn.classList.contains('is-copied')).toBe(false);

    act(() => { vi.advanceTimersByTime(1500); });
    expect(cmdCopyBtn.classList.contains('is-copied')).toBe(false);
    expect(onSend).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('collapses and expands built-in phrases and commands and persists preference in localStorage', () => {
    const view = renderPanel({
      data: { history: [], sessionHistory: {}, commands: ['/mine'], phrases: ['my phrase'] },
    });

    const phraseToggle = document.querySelector('[data-qp-section="phrase"] .qp-sub-header-toggle') as HTMLButtonElement;
    expect(phraseToggle.getAttribute('aria-expanded')).toBe('true');
    expect(document.querySelector('[data-qp-section="phrase"] .qp-builtin-chips')).not.toBeNull();

    fireEvent.click(phraseToggle);
    expect(phraseToggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('[data-qp-section="phrase"] .qp-builtin-chips')).toBeNull();
    expect(localStorage.getItem('imcodes:qp:builtin-phrases-collapsed')).toBe('true');

    view.unmount();

    renderPanel({
      data: { history: [], sessionHistory: {}, commands: ['/mine'], phrases: ['my phrase'] },
    });
    const reopenedToggle = document.querySelector('[data-qp-section="phrase"] .qp-sub-header-toggle') as HTMLButtonElement;
    expect(reopenedToggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('[data-qp-section="phrase"] .qp-builtin-chips')).toBeNull();

    fireEvent.click(reopenedToggle);
    expect(reopenedToggle.getAttribute('aria-expanded')).toBe('true');
    expect(document.querySelector('[data-qp-section="phrase"] .qp-builtin-chips')).not.toBeNull();
    expect(localStorage.getItem('imcodes:qp:builtin-phrases-collapsed')).toBe('false');
  });

  it('ignores out-of-order clipboard completions so an older copy cannot overwrite newer card feedback', async () => {
    let resolveFirst!: () => void;
    let resolveSecond!: () => void;
    const writeText = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((r) => { resolveFirst = r; }))
      .mockImplementationOnce(() => new Promise<void>((r) => { resolveSecond = r; }));
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    renderPanel({
      data: { history: [], sessionHistory: {}, commands: [], phrases: ['first phrase', 'second phrase'] },
    });

    const copyBtns = Array.from(document.querySelectorAll('[data-qp-section="phrase"] .qp-card-copy-btn')) as HTMLButtonElement[];
    expect(copyBtns).toHaveLength(2);

    // Trigger copy A (remains pending), then immediately copy B -> synchronous writeText calls keep user activation
    fireEvent.click(copyBtns[0]!);
    fireEvent.click(copyBtns[1]!);
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(writeText).toHaveBeenNthCalledWith(1, 'first phrase');
    expect(writeText).toHaveBeenNthCalledWith(2, 'second phrase');

    // Second copy finishes first
    resolveSecond();
    await act(async () => { await Promise.resolve(); });
    expect(copyBtns[1]!.classList.contains('is-copied')).toBe(true);
    expect(copyBtns[0]!.classList.contains('is-copied')).toBe(false);

    // Out-of-order resolution of first copy MUST NOT overwrite second card's feedback
    resolveFirst();
    await act(async () => { await Promise.resolve(); });
    expect(copyBtns[1]!.classList.contains('is-copied')).toBe(true);
    expect(copyBtns[1]!.textContent).toBe('✓');
    expect(copyBtns[0]!.classList.contains('is-copied')).toBe(false);
    expect(copyBtns[0]!.textContent).not.toBe('✓');
  });

  it('invalidates pending clipboard callbacks on panel close/reopen and unmount without registering new timers', async () => {
    let resolveAfterClose!: () => void;
    let resolveAfterUnmount!: () => void;
    const writeText = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((r) => { resolveAfterClose = r; }))
      .mockImplementationOnce(() => new Promise<void>((r) => { resolveAfterUnmount = r; }));
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const view = renderPanel({
      data: { history: [], sessionHistory: {}, commands: [], phrases: ['phrase close', 'phrase unmount'] },
    });

    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

    // Case 1: Copy, then close & reopen before Promise resolves
    const copyBtnClose = document.querySelectorAll('[data-qp-section="phrase"] .qp-card-copy-btn')[0] as HTMLButtonElement;
    fireEvent.click(copyBtnClose);
    setTimeoutSpy.mockClear();

    view.rerender(
      <QuickInputPanel
        open={false}
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onSend={vi.fn()}
        agentType="claude-code"
        sessionName="session-a"
        data={{ history: [], sessionHistory: {}, commands: [], phrases: ['phrase close', 'phrase unmount'] }}
        loaded
        onAddCommand={vi.fn()}
        onAddPhrase={vi.fn()}
        onRemoveCommand={vi.fn()}
        onRemovePhrase={vi.fn()}
        onRemoveHistory={vi.fn()}
        onRemoveSessionHistory={vi.fn()}
        onClearHistory={vi.fn()}
        onClearSessionHistory={vi.fn()}
      />,
    );
    view.rerender(
      <QuickInputPanel
        open
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onSend={vi.fn()}
        agentType="claude-code"
        sessionName="session-a"
        data={{ history: [], sessionHistory: {}, commands: [], phrases: ['phrase close', 'phrase unmount'] }}
        loaded
        onAddCommand={vi.fn()}
        onAddPhrase={vi.fn()}
        onRemoveCommand={vi.fn()}
        onRemovePhrase={vi.fn()}
        onRemoveHistory={vi.fn()}
        onRemoveSessionHistory={vi.fn()}
        onClearHistory={vi.fn()}
        onClearSessionHistory={vi.fn()}
      />,
    );

    resolveAfterClose();
    await act(async () => { await Promise.resolve(); });
    expect(setTimeoutSpy).not.toHaveBeenCalled();
    expect(document.querySelector('.qp-card-copy-btn.is-copied')).toBeNull();

    // Case 2: Copy, then unmount before Promise resolves
    const copyBtnUnmount = document.querySelectorAll('[data-qp-section="phrase"] .qp-card-copy-btn')[1] as HTMLButtonElement;
    fireEvent.click(copyBtnUnmount);
    setTimeoutSpy.mockClear();

    view.unmount();
    resolveAfterUnmount();
    await act(async () => { await Promise.resolve(); });
    expect(setTimeoutSpy).not.toHaveBeenCalled();

    setTimeoutSpy.mockRestore();
  });

  it('still expires first copy feedback after 1500ms if a subsequent copy fails or stays pending', async () => {
    vi.useFakeTimers();
    let resolvePending!: () => void;
    const writeText = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('clipboard unavailable'))
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(() => new Promise<void>((r) => { resolvePending = r; }));
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    renderPanel({
      data: { history: [], sessionHistory: {}, commands: [], phrases: ['first', 'second'] },
    });

    const copyBtns = Array.from(document.querySelectorAll('[data-qp-section="phrase"] .qp-card-copy-btn')) as HTMLButtonElement[];

    // Case 1: First copy succeeds -> second copy fails -> first ✓ still expires at 1500ms
    fireEvent.click(copyBtns[0]!);
    await act(async () => { await Promise.resolve(); });
    expect(copyBtns[0]!.classList.contains('is-copied')).toBe(true);

    fireEvent.click(copyBtns[1]!);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(copyBtns[1]!.classList.contains('is-copied')).toBe(false);

    act(() => { vi.advanceTimersByTime(1500); });
    expect(copyBtns[0]!.classList.contains('is-copied')).toBe(false);

    // Case 2: First copy succeeds -> second copy stays pending past 1500ms -> first ✓ still expires at 1500ms, and second eventually sets ✓
    fireEvent.click(copyBtns[0]!);
    await act(async () => { await Promise.resolve(); });
    expect(copyBtns[0]!.classList.contains('is-copied')).toBe(true);

    fireEvent.click(copyBtns[1]!);
    act(() => { vi.advanceTimersByTime(1500); });
    expect(copyBtns[0]!.classList.contains('is-copied')).toBe(false);
    expect(copyBtns[1]!.classList.contains('is-copied')).toBe(false);

    resolvePending();
    await act(async () => { await Promise.resolve(); });
    expect(copyBtns[1]!.classList.contains('is-copied')).toBe(true);
  });
});

describe('useQuickData oversized entry filtering & sync resilience', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    apiFetchMock.mockReset();
    localStorage.clear();
    mockExpectedUserId = 'user-1';
    mockApiBaseUrl = 'https://im.test';
    mockAuthIdentityEpoch = 1;
    __resetQuickDataForTests();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    __resetQuickDataForTests();
    localStorage.clear();
    mockExpectedUserId = null;
  });

  function renderQuickDataHarness() {
    let apiRef!: ReturnType<typeof useQuickData>;
    function Harness() {
      apiRef = useQuickData();
      return <div data-testid="hist">{apiRef.data.history.join('|')}</div>;
    }
    const view = render(<Harness />);
    return { view, getQuick: () => apiRef };
  }

  it('omits >500-char entries from PUT body while still syncing subsequent normal history entries', async () => {
    apiFetchMock
      .mockResolvedValueOnce({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] }, version: 'v1:0' })
      .mockResolvedValueOnce({ ok: true, version: 'v1:1' });

    const { getQuick } = renderQuickDataHarness();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const overlong = 'L'.repeat(501);
    act(() => {
      getQuick().recordHistory(overlong, 'sess-1');
      vi.advanceTimersByTime(10);
      getQuick().recordHistory('normal-1', 'sess-1');
      vi.advanceTimersByTime(10);
      getQuick().recordHistory('normal-2', 'sess-1');
    });

    await act(async () => {
      vi.advanceTimersByTime(2100);
      await Promise.resolve();
      await Promise.resolve();
    });

    const putCall = apiFetchMock.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === 'PUT');
    expect(putCall).toBeDefined();
    const sent = JSON.parse((putCall![1] as RequestInit).body as string) as { data: QuickData };
    expect(sent.data.history).toEqual(['normal-2', 'normal-1']);
    expect(sent.data.sessionHistory['sess-1']).toEqual(['normal-2', 'normal-1']);
    expect(sent.data.historyTimestamps?.[overlong]).toBeUndefined();
    expect(sent.data.sessionHistoryTimestamps?.['sess-1']?.[overlong]).toBeUndefined();
    expect(getQuick().data.history).toEqual(['normal-2', 'normal-1', overlong]);
  });

  it('enforces exact UTF-16 length boundary (500 synced, 501 local-only) for ASCII, CJK, and emoji', async () => {
    const exact500Emoji = '😀'.repeat(250);
    const over501Emoji = `${exact500Emoji}x`;
    const exact500Cjk = '中'.repeat(500);
    const over501Cjk = '中'.repeat(501);
    expect(exact500Emoji.length).toBe(500);
    expect(over501Emoji.length).toBe(501);

    apiFetchMock
      .mockResolvedValueOnce({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] }, version: 'v1:0' })
      .mockResolvedValueOnce({ ok: true, version: 'v1:1' });

    const { getQuick } = renderQuickDataHarness();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    act(() => {
      getQuick().recordHistory(exact500Emoji, 'sess-1');
      vi.advanceTimersByTime(10);
      getQuick().recordHistory(over501Emoji, 'sess-1');
      vi.advanceTimersByTime(10);
      getQuick().recordHistory(exact500Cjk, 'sess-1');
      vi.advanceTimersByTime(10);
      getQuick().recordHistory(over501Cjk, 'sess-1');
    });

    await act(async () => {
      vi.advanceTimersByTime(2100);
      await Promise.resolve();
      await Promise.resolve();
    });

    const putCall = apiFetchMock.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === 'PUT');
    const sent = JSON.parse((putCall![1] as RequestInit).body as string) as { data: QuickData };
    expect(sent.data.history).toEqual([exact500Cjk, exact500Emoji]);
    expect(getQuick().data.history).toEqual([over501Cjk, exact500Cjk, over501Emoji, exact500Emoji]);
  });

  it('preserves >500-char local entries across GET refetch, 409 CAS rebase without retry loop, and reload without reviving deleted items', async () => {
    const overlong = 'O'.repeat(505);
    const conflictBody = JSON.stringify({
      error: 'version_conflict',
      data: {
        history: ['from-other-device'],
        sessionHistory: { 'sess-1': ['from-other-device'] },
        historyTimestamps: { 'from-other-device': 2000 },
        sessionHistoryTimestamps: { 'sess-1': { 'from-other-device': 2000 } },
        commands: [],
        phrases: [],
      },
      version: 'v1:remote',
    });

    apiFetchMock
      .mockResolvedValueOnce({
        data: {
          history: ['to-delete'],
          sessionHistory: { 'sess-1': ['to-delete'] },
          historyTimestamps: { 'to-delete': 1000 },
          sessionHistoryTimestamps: { 'sess-1': { 'to-delete': 1000 } },
          commands: [],
          phrases: [],
        },
        version: 'v1:init',
      })
      .mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409, body: conflictBody }))
      .mockResolvedValueOnce({ ok: true, version: 'v1:after-rebase' })
      .mockResolvedValueOnce({
        data: {
          history: ['later-remote', 'from-other-device', 'local-normal'],
          sessionHistory: { 'sess-1': ['later-remote', 'from-other-device', 'local-normal'] },
          historyTimestamps: { 'later-remote': 4000, 'from-other-device': 2000, 'local-normal': 3000 },
          sessionHistoryTimestamps: { 'sess-1': { 'later-remote': 4000, 'from-other-device': 2000, 'local-normal': 3000 } },
          commands: [],
          phrases: [],
        },
        version: 'v1:later',
      });

    const { getQuick, view } = renderQuickDataHarness();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    act(() => {
      getQuick().removeHistory('to-delete');
      getQuick().recordHistory(overlong, 'sess-1');
      getQuick().recordHistory('local-normal', 'sess-1');
    });

    await act(async () => {
      vi.advanceTimersByTime(2100);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Only 1 conflict + 1 rebased PUT (no infinite 409 loop), PUT excludes overlong & deleted item.
    const putCalls = apiFetchMock.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === 'PUT');
    expect(putCalls).toHaveLength(2);
    const rebasedPut = JSON.parse((putCalls[1]![1] as RequestInit).body as string) as { data: QuickData; expectedVersion?: string };
    expect(rebasedPut.expectedVersion).toBe('v1:remote');
    expect(rebasedPut.data.history).not.toContain(overlong);
    expect(rebasedPut.data.history).not.toContain('to-delete');
    expect(rebasedPut.data.history).toContain('local-normal');
    expect(rebasedPut.data.history).toContain('from-other-device');

    // Local UI keeps overlong item alongside remote & normal items, without deleted item.
    expect(getQuick().data.history).toContain(overlong);
    expect(getQuick().data.history).toContain('local-normal');
    expect(getQuick().data.history).toContain('from-other-device');
    expect(getQuick().data.history).not.toContain('to-delete');

    // Visibility refetch from server (which never has overlong) MUST preserve overlong locally.
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(getQuick().data.history).toContain(overlong);
    expect(getQuick().data.history).toContain('later-remote');
    expect(getQuick().data.history).not.toContain('to-delete');

    // Full reload on same device/user preserves overlong locally while staying isolated from other users.
    view.unmount();
    __simulateReloadForTests({ clientId: 'tab-2' });
    apiFetchMock.mockResolvedValueOnce({
      data: {
        history: ['later-remote', 'from-other-device', 'local-normal'],
        sessionHistory: { 'sess-1': ['later-remote', 'from-other-device', 'local-normal'] },
        commands: [],
        phrases: [],
      },
      version: 'v1:later',
    });
    const reloaded = renderQuickDataHarness();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(reloaded.getQuick().data.history).toContain(overlong);

    // Other user never sees user-1's local-only overlong entry.
    reloaded.view.unmount();
    setMockAuthIdentity('user-2');
    apiFetchMock.mockResolvedValueOnce({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] }, version: 'v1:u2' });
    const otherUser = renderQuickDataHarness();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(otherUser.getQuick().data.history).toEqual([]);
  });

  it('filters >500 items on pending snapshot replay and rate-limits permanent 4xx warnings', async () => {
    const scopeKey = 'https://im.test|user-1';
    const pendingKey = `imcodes.quick_data.pending:${encodeURIComponent(scopeKey)}:stuck-tab`;
    const overlong = 'P'.repeat(502);
    // Simulate a legacy pending snapshot created before the fix with overlong entries in baseline and target.
    localStorage.setItem(pendingKey, JSON.stringify({
      v: 3,
      entryId: 'stuck-tab:1',
      clientId: 'stuck-tab',
      scopeKey,
      updatedAt: 1000,
      baseline: { history: [overlong], sessionHistory: { 'sess-1': [overlong] }, commands: [], phrases: [] },
      target: {
        history: ['recovered-normal', overlong],
        sessionHistory: { 'sess-1': ['recovered-normal', overlong] },
        historyTimestamps: { 'recovered-normal': 2000, [overlong]: 1500 },
        sessionHistoryTimestamps: { 'sess-1': { 'recovered-normal': 2000, [overlong]: 1500 } },
        commands: [],
        phrases: [],
      },
    }));

    apiFetchMock
      .mockResolvedValueOnce({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] }, version: 'v1:0' })
      .mockResolvedValueOnce({ ok: true, version: 'v1:1' });

    const { getQuick } = renderQuickDataHarness();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

    const replayPut = apiFetchMock.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === 'PUT');
    expect(replayPut).toBeDefined();
    const sent = JSON.parse((replayPut![1] as RequestInit).body as string) as { data: QuickData };
    expect(sent.data.history).toEqual(['recovered-normal']);
    expect(sent.data.sessionHistory['sess-1']).toEqual(['recovered-normal']);
    expect(getQuick().data.history).toEqual(['recovered-normal', overlong]);

    // Rate-limited permanent 4xx warning (at most once per cooldown, no console.error spam).
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const permanent400 = Object.assign(new Error('API 400: invalid_data'), {
        status: 400,
        code: 'invalid_data',
        body: JSON.stringify({ error: 'invalid_data' }),
      });
      apiFetchMock.mockRejectedValueOnce(permanent400).mockRejectedValueOnce(permanent400);

      act(() => { getQuick().recordHistory('trigger-400-1', 'sess-1'); });
      await act(async () => { vi.advanceTimersByTime(2100); await Promise.resolve(); await Promise.resolve(); });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[1]).toEqual({ status: 400, error: 'invalid_data' });
      expect(errSpy).not.toHaveBeenCalled();

      // Immediate second 400 within 60s window MUST be suppressed by rate limiter.
      act(() => { getQuick().recordHistory('trigger-400-2', 'sess-1'); });
      await act(async () => { vi.advanceTimersByTime(2100); await Promise.resolve(); await Promise.resolve(); });
      expect(warnSpy).toHaveBeenCalledTimes(1);

      // After 60s cooldown, next 400 logs again cleanly.
      vi.advanceTimersByTime(60_001);
      apiFetchMock.mockRejectedValueOnce(permanent400);
      act(() => { getQuick().recordHistory('trigger-400-3', 'sess-1'); });
      await act(async () => { vi.advanceTimersByTime(2100); await Promise.resolve(); await Promise.resolve(); });
      expect(warnSpy).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it('bounds commands and phrases across consecutive adds, normalizeQuickData, three-way merge (>200), and >500 PUT filtering', async () => {
    // 1. normalizeQuickData caps commands/phrases at 200
    const normalized = normalizeQuickData({
      history: [],
      sessionHistory: {},
      commands: Array.from({ length: 215 }, (_, i) => `/c-${i}`),
      phrases: Array.from({ length: 215 }, (_, i) => `p-${i}`),
    });
    expect(normalized.commands).toHaveLength(CUSTOM_LIST_MAX);
    expect(normalized.phrases).toHaveLength(CUSTOM_LIST_MAX);

    // 2. Cross-device three-way merge where server (120) + local new (120) exceeds 200 MUST cap at 200
    const mergedOver200 = mergeQuickDataThreeWay(
      { history: [], sessionHistory: {}, commands: [], phrases: [] },
      {
        history: [],
        sessionHistory: {},
        commands: Array.from({ length: 120 }, (_, i) => `/local-${i}`),
        phrases: Array.from({ length: 120 }, (_, i) => `local-p-${i}`),
      },
      {
        history: [],
        sessionHistory: {},
        commands: Array.from({ length: 120 }, (_, i) => `/srv-${i}`),
        phrases: Array.from({ length: 120 }, (_, i) => `srv-p-${i}`),
      },
    );
    expect(mergedOver200.commands).toHaveLength(CUSTOM_LIST_MAX);
    expect(mergedOver200.phrases).toHaveLength(CUSTOM_LIST_MAX);

    // 3. Consecutive adds (>200) and >500 commands/phrases keep client state <=200 and PUT body strictly <=500 & <=200
    apiFetchMock
      .mockResolvedValueOnce({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] }, version: 'v1:0' })
      .mockResolvedValueOnce({ ok: true, version: 'v1:1' });

    const { getQuick } = renderQuickDataHarness();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const longCmd = `/${'x'.repeat(505)}`;
    const longPhrase = 'y'.repeat(505);
    act(() => {
      for (let i = 0; i < 205; i++) {
        getQuick().addCommand(`/cmd-${i}`);
        getQuick().addPhrase(`phrase-${i}`);
      }
      getQuick().addCommand(longCmd);
      getQuick().addPhrase(longPhrase);
    });
    expect(getQuick().data.commands).toHaveLength(CUSTOM_LIST_MAX);
    expect(getQuick().data.phrases).toHaveLength(CUSTOM_LIST_MAX);

    await act(async () => {
      vi.advanceTimersByTime(2100);
      await Promise.resolve();
      await Promise.resolve();
    });

    const putCall = apiFetchMock.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === 'PUT');
    const sent = JSON.parse((putCall![1] as RequestInit).body as string) as { data: QuickData };
    expect(sent.data.commands.length).toBeLessThanOrEqual(CUSTOM_LIST_MAX);
    expect(sent.data.phrases.length).toBeLessThanOrEqual(CUSTOM_LIST_MAX);
    expect(sent.data.commands.every((c) => c.length <= 500)).toBe(true);
    expect(sent.data.phrases.every((p) => p.length <= 500)).toBe(true);

    // Direct helper sanity check
    const sanitized = sanitizeQuickDataForSync({
      history: [],
      sessionHistory: {},
      commands: ['/ok', longCmd],
      phrases: ['ok-phrase', longPhrase],
    });
    expect(sanitized.commands).toEqual(['/ok']);
    expect(sanitized.phrases).toEqual(['ok-phrase']);
  });

  it('keeps all 200 syncable history items and local >500 entries independent across full-200 GET and 409 rebase', async () => {
    const scopeKey = 'https://im.test|user-1';
    const localOnlyKey = `imcodes.quick_data.local_only:${encodeURIComponent(scopeKey)}`;
    const newerOverlong = 'N'.repeat(505);
    const items200 = Array.from({ length: 200 }, (_, i) => `srv-${200 - i}`); // srv-200 (newest) .. srv-1 (oldest)
    const ts200 = Object.fromEntries(items200.map((item, idx) => [item, 10_000 - idx * 10]));

    // Seed local-only storage with a newer >500 entry (ts=20_000 > 10_000)
    localStorage.setItem(localOnlyKey, JSON.stringify({
      v: 1,
      scopeKey,
      data: {
        history: [newerOverlong],
        sessionHistory: { 'sess-1': [newerOverlong] },
        historyTimestamps: { [newerOverlong]: 20_000 },
        sessionHistoryTimestamps: { 'sess-1': { [newerOverlong]: 20_000 } },
        commands: [],
        phrases: [],
      },
    }));

    const conflictPayload = JSON.stringify({
      error: 'version_conflict',
      data: {
        history: items200,
        sessionHistory: { 'sess-1': items200 },
        historyTimestamps: ts200,
        sessionHistoryTimestamps: { 'sess-1': ts200 },
        commands: [],
        phrases: ['remote-phrase'],
      },
      version: 'v1:conflict-200',
    });

    apiFetchMock
      // Initial GET has 199 items so local adds 1 short phrase before hitting 409 with 200 items
      .mockResolvedValueOnce({
        data: {
          history: items200.slice(1), // 199 items (srv-199 .. srv-1)
          sessionHistory: { 'sess-1': items200.slice(1) },
          historyTimestamps: Object.fromEntries(items200.slice(1).map((item, idx) => [item, 9_990 - idx * 10])),
          sessionHistoryTimestamps: {
            'sess-1': Object.fromEntries(items200.slice(1).map((item, idx) => [item, 9_990 - idx * 10])),
          },
          commands: [],
          phrases: [],
        },
        version: 'v1:init',
      })
      .mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409, body: conflictPayload }))
      .mockResolvedValueOnce({ ok: true, version: 'v1:after-409' })
      // Later GET brings 200 items that are ALL newer than an older local-only item
      .mockResolvedValueOnce({
        data: {
          history: items200,
          sessionHistory: { 'sess-1': items200 },
          historyTimestamps: Object.fromEntries(items200.map((item, idx) => [item, 50_000 - idx * 10])),
          sessionHistoryTimestamps: {
            'sess-1': Object.fromEntries(items200.map((item, idx) => [item, 50_000 - idx * 10])),
          },
          commands: [],
          phrases: ['remote-phrase'],
        },
        version: 'v1:newer-200',
      })
      .mockResolvedValueOnce({ ok: true, version: 'v1:after-phrase-2' });

    const { getQuick } = renderQuickDataHarness();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    // Edit phrase (must hit 409 against full-200 conflict, then retry PUT with ALL 200 valid items intact!)
    act(() => { getQuick().addPhrase('local-phrase'); });
    await act(async () => {
      vi.advanceTimersByTime(2100);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const putCalls = apiFetchMock.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === 'PUT');
    expect(putCalls).toHaveLength(2);
    const rebasedPut = JSON.parse((putCalls[1]![1] as RequestInit).body as string) as { data: QuickData };
    expect(rebasedPut.data.history).toHaveLength(200);
    expect(rebasedPut.data.history).toContain('srv-1');
    expect(rebasedPut.data.history).toContain('srv-200');
    expect(rebasedPut.data.sessionHistory['sess-1']).toHaveLength(200);
    expect(rebasedPut.data.sessionHistory['sess-1']).toContain('srv-1');
    expect(rebasedPut.data.phrases).toEqual(['remote-phrase', 'local-phrase']);
    expect(getQuick().data.history[0]).toBe(newerOverlong);
    expect(getQuick().data.history).toHaveLength(200);

    // Visibility GET where all 200 synced items are NEWER (50_000 > 20_000), followed by another phrase edit:
    // display view shows the 200 newer synced items, yet newerOverlong MUST NOT be evicted from local-only storage!
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(getQuick().data.history).toHaveLength(200);

    act(() => { getQuick().addPhrase('local-phrase-2'); });
    await act(async () => {
      vi.advanceTimersByTime(2100);
      await Promise.resolve();
      await Promise.resolve();
    });

    const storedAfterFullSync = JSON.parse(localStorage.getItem(localOnlyKey)!) as { data: QuickData };
    expect(storedAfterFullSync.data.history).toEqual([newerOverlong]);
    expect(storedAfterFullSync.data.sessionHistory['sess-1']).toEqual([newerOverlong]);

    const finalPut = JSON.parse((apiFetchMock.mock.calls.at(-1)![1] as RequestInit).body as string) as { data: QuickData };
    expect(finalPut.data.history).toHaveLength(200);
    expect(finalPut.data.history).toContain('srv-1');
    expect(finalPut.data.sessionHistory['sess-1']).toHaveLength(200);
    expect(finalPut.data.phrases).toContain('local-phrase-2');
  });

  it('prevents stale same-account tabs and pending replays from wiping or resurrecting local-only entries', async () => {
    const scopeKey = 'https://im.test|user-1';
    const localOnlyKey = `imcodes.quick_data.local_only:${encodeURIComponent(scopeKey)}`;
    const pendingPrefix = `imcodes.quick_data.pending:${encodeURIComponent(scopeKey)}:`;
    const overlongA = 'A'.repeat(505);
    const overlongB = 'B'.repeat(505);

    // 1. Tab B is open with empty memory while Tab A saves overlongA; Tab B then edits a short phrase,
    // hits 409, and gets visibility refetch -> reload MUST retain overlongA.
    apiFetchMock
      .mockResolvedValueOnce({ data: { history: ['s1'], sessionHistory: {}, commands: [], phrases: [] }, version: 'v1:0' })
      .mockRejectedValueOnce(Object.assign(new Error('conflict'), {
        status: 409,
        body: JSON.stringify({
          error: 'version_conflict',
          data: { history: ['s1'], sessionHistory: {}, commands: [], phrases: ['srv-p'] },
          version: 'v1:1',
        }),
      }))
      .mockResolvedValueOnce({ ok: true, version: 'v1:2' })
      .mockResolvedValueOnce({
        data: { history: ['s1'], sessionHistory: {}, commands: [], phrases: ['srv-p', 'tab-b-p'] },
        version: 'v1:2',
      });

    const tabB = renderQuickDataHarness();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    // Tab A writes overlongA to shared account-scoped local-only store while Tab B's memory still has [].
    localStorage.setItem(localOnlyKey, JSON.stringify({
      v: 1,
      scopeKey,
      data: {
        history: [overlongA],
        sessionHistory: {},
        historyTimestamps: { [overlongA]: 5000 },
        commands: [],
        phrases: [],
      },
    }));

    // Stale Tab B edits short phrase -> PUT 409 -> rebase -> PUT 200 -> visibility GET.
    act(() => { tabB.getQuick().addPhrase('tab-b-p'); });
    await act(async () => {
      vi.advanceTimersByTime(2100);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    tabB.view.unmount();
    __simulateReloadForTests({ clientId: 'tab-reload-1' });
    apiFetchMock.mockResolvedValueOnce({
      data: { history: ['s1'], sessionHistory: {}, commands: [], phrases: ['srv-p', 'tab-b-p'] },
      version: 'v1:2',
    });
    const afterAddReload = renderQuickDataHarness();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(afterAddReload.getQuick().data.history).toContain(overlongA);
    expect(afterAddReload.getQuick().data.phrases).toEqual(['srv-p', 'tab-b-p']);

    // 2. Stale Tab C still has overlongA in memory; Tab A deletes overlongA and adds overlongB;
    // Tab C then edits a short phrase (and hits GET) -> overlongA MUST stay deleted (never resurrected) and overlongB stays.
    // (`afterAddReload` currently plays stale Tab C with overlongA in memory!)
    localStorage.setItem(localOnlyKey, JSON.stringify({
      v: 1,
      scopeKey,
      data: {
        history: [overlongB],
        sessionHistory: {},
        historyTimestamps: { [overlongB]: 6000 },
        commands: [],
        phrases: [],
      },
    }));

    apiFetchMock.mockResolvedValueOnce({ ok: true, version: 'v1:3' });
    act(() => { afterAddReload.getQuick().addPhrase('tab-c-short'); });
    await act(async () => {
      vi.advanceTimersByTime(2100);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(afterAddReload.getQuick().data.history).not.toContain(overlongA);
    expect(afterAddReload.getQuick().data.history).toContain(overlongB);

    // 3. Stale pending snapshot replay from an older tab carrying deleted overlongA in BOTH baseline and target
    // MUST NOT resurrect overlongA once account local-only store exists without it; an explicit pending delete MUST also apply.
    afterAddReload.view.unmount();
    __simulateReloadForTests({ clientId: 'tab-reload-2' });
    localStorage.setItem(`${pendingPrefix}stale-tab`, JSON.stringify({
      v: 3,
      entryId: 'stale-tab:1',
      clientId: 'stale-tab',
      scopeKey,
      updatedAt: 1000,
      baseline: { history: [overlongA, overlongB], sessionHistory: {}, commands: [], phrases: [] },
      target: {
        history: [overlongA], // deleted overlongB explicitly, untouched overlongA already deleted by Tab A
        sessionHistory: {},
        commands: [],
        phrases: ['from-pending-sync'],
      },
    }));

    apiFetchMock
      .mockResolvedValueOnce({
        data: { history: ['s1'], sessionHistory: {}, commands: [], phrases: ['srv-p', 'tab-b-p', 'tab-c-short'] },
        version: 'v1:3',
      })
      .mockResolvedValueOnce({ ok: true, version: 'v1:4' });
    const afterPendingReplay = renderQuickDataHarness();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

    expect(afterPendingReplay.getQuick().data.history).not.toContain(overlongA);
    expect(afterPendingReplay.getQuick().data.history).not.toContain(overlongB);
    expect(afterPendingReplay.getQuick().data.phrases).toContain('from-pending-sync');

    afterPendingReplay.view.unmount();
    __simulateReloadForTests({ clientId: 'tab-reload-3' });
    apiFetchMock.mockResolvedValueOnce({
      data: {
        history: ['s1'],
        sessionHistory: {},
        commands: [],
        phrases: ['srv-p', 'tab-b-p', 'tab-c-short', 'from-pending-sync'],
      },
      version: 'v1:4',
    });
    const finalTab = renderQuickDataHarness();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(finalTab.getQuick().data.history).toEqual(['s1']);

    // Direct mutator round-trip: record overlongC -> immediate reload preserves it -> removeHistory -> reload keeps deleted
    const overlongC = 'C'.repeat(505);
    act(() => { finalTab.getQuick().recordHistory(overlongC); });
    finalTab.view.unmount();
    __simulateReloadForTests({ clientId: 'tab-reload-4' });
    apiFetchMock.mockResolvedValueOnce({
      data: {
        history: ['s1'],
        sessionHistory: {},
        commands: [],
        phrases: ['srv-p', 'tab-b-p', 'tab-c-short', 'from-pending-sync'],
      },
      version: 'v1:4',
    });
    const tabAfterC = renderQuickDataHarness();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(tabAfterC.getQuick().data.history).toEqual([overlongC, 's1']);

    act(() => { tabAfterC.getQuick().removeHistory(overlongC); });
    tabAfterC.view.unmount();
    __simulateReloadForTests({ clientId: 'tab-reload-5' });
    apiFetchMock.mockResolvedValueOnce({
      data: {
        history: ['s1'],
        sessionHistory: {},
        commands: [],
        phrases: ['srv-p', 'tab-b-p', 'tab-c-short', 'from-pending-sync'],
      },
      version: 'v1:4',
    });
    const tabAfterDeleteC = renderQuickDataHarness();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(tabAfterDeleteC.getQuick().data.history).toEqual(['s1']);
  });

  it('applies legacy pending local-only add/delete deltas idempotently by entryId even when cloud PUT fails and slot remains', async () => {
    const scopeKey = 'https://im.test|user-1';
    const pendingPrefix = `imcodes.quick_data.pending:${encodeURIComponent(scopeKey)}:`;
    const localOnlyKey = `imcodes.quick_data.local_only:${encodeURIComponent(scopeKey)}`;
    const longAdded = 'M'.repeat(505);
    const longKeep = 'K'.repeat(505);
    const longDeleted = 'D'.repeat(505);

    // Part A: legacy slot has baseline without longAdded, target adds longAdded + sync items,
    // first GET migrates longAdded while replay PUT fails (503) so legacy-add:1 remains in storage.
    localStorage.setItem(`${pendingPrefix}legacy-add`, JSON.stringify({
      v: 3,
      entryId: 'legacy-add:1',
      clientId: 'legacy-add',
      scopeKey,
      updatedAt: 1000,
      baseline: { history: [], sessionHistory: {}, commands: [], phrases: [] },
      target: {
        history: [longAdded, 'sync-item'],
        sessionHistory: { 'sess-1': [longAdded, 'sync-item'] },
        historyTimestamps: { [longAdded]: 2000, 'sync-item': 1900 },
        sessionHistoryTimestamps: { 'sess-1': { [longAdded]: 2000, 'sync-item': 1900 } },
        commands: [],
        phrases: ['sync-phrase'],
      },
    }));

    apiFetchMock
      .mockResolvedValueOnce({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] }, version: 'v1:0' })
      .mockRejectedValueOnce(new Error('503 Service Unavailable'));

    const firstMount = renderQuickDataHarness();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

    expect(firstMount.getQuick().data.history).toEqual([longAdded, 'sync-item']);
    expect(firstMount.getQuick().data.sessionHistory['sess-1']).toEqual([longAdded, 'sync-item']);
    // Pending slot is STILL on disk because PUT failed.
    expect(localStorage.getItem(`${pendingPrefix}legacy-add`)).not.toBeNull();

    // User deletes longAdded before cloud PUT ever succeeded, then reloads.
    act(() => { firstMount.getQuick().removeHistory(longAdded); });
    expect(firstMount.getQuick().data.history).not.toContain(longAdded);

    firstMount.view.unmount();
    __simulateReloadForTests({ clientId: 'tab-after-del' });
    apiFetchMock
      .mockResolvedValueOnce({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] }, version: 'v1:0' })
      .mockResolvedValueOnce({ ok: true, version: 'v1:1' });

    const secondMount = renderQuickDataHarness();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

    // longAdded MUST NOT resurrect in global or session history, while sync-item & sync-phrase replay cleanly!
    expect(secondMount.getQuick().data.history).toEqual(['sync-item']);
    expect(secondMount.getQuick().data.sessionHistory['sess-1']).toEqual(['sync-item']);
    const replayPutA = JSON.parse((apiFetchMock.mock.calls.at(-1)![1] as RequestInit).body as string) as { data: QuickData };
    expect(replayPutA.data.history).toEqual(['sync-item']);
    expect(replayPutA.data.phrases).toEqual(['sync-phrase']);
    expect(localStorage.getItem(`${pendingPrefix}legacy-add`)).toBeNull();

    // Part B: legacy slot explicitly deletes longDeleted while PUT fails (503), user re-records longDeleted,
    // then reloads -> slot still replays synced phrase without re-deleting longDeleted.
    secondMount.view.unmount();
    __simulateReloadForTests({ clientId: 'tab-del-1' });
    localStorage.setItem(localOnlyKey, JSON.stringify({
      v: 1,
      scopeKey,
      data: {
        history: [longDeleted, longKeep],
        sessionHistory: { 'sess-1': [longDeleted, longKeep] },
        historyTimestamps: { [longDeleted]: 3000, [longKeep]: 2000 },
        sessionHistoryTimestamps: { 'sess-1': { [longDeleted]: 3000, [longKeep]: 2000 } },
        commands: [],
        phrases: [],
      },
    }));
    localStorage.setItem(`${pendingPrefix}legacy-del`, JSON.stringify({
      v: 3,
      entryId: 'legacy-del:1',
      clientId: 'legacy-del',
      scopeKey,
      updatedAt: 4000,
      baseline: {
        history: [longDeleted],
        sessionHistory: { 'sess-1': [longDeleted] },
        commands: [],
        phrases: [],
      },
      target: {
        history: ['sync-item'],
        sessionHistory: { 'sess-1': ['sync-item'] },
        commands: [],
        phrases: ['sync-phrase', 'from-legacy-del-slot'],
      },
    }));

    apiFetchMock
      .mockResolvedValueOnce({ data: { history: ['sync-item'], sessionHistory: { 'sess-1': ['sync-item'] }, commands: [], phrases: ['sync-phrase'] }, version: 'v1:1' })
      .mockRejectedValueOnce(new Error('503 Service Unavailable'));

    const delFirst = renderQuickDataHarness();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(delFirst.getQuick().data.history).not.toContain(longDeleted);
    expect(delFirst.getQuick().data.history).toContain(longKeep);

    // User re-records longDeleted while legacy-del:1 is still un-acked in localStorage.
    vi.advanceTimersByTime(1000);
    act(() => { delFirst.getQuick().recordHistory(longDeleted, 'sess-1'); });
    expect(delFirst.getQuick().data.history).toContain(longDeleted);

    delFirst.view.unmount();
    __simulateReloadForTests({ clientId: 'tab-del-2' });
    apiFetchMock
      .mockResolvedValueOnce({ data: { history: ['sync-item'], sessionHistory: { 'sess-1': ['sync-item'] }, commands: [], phrases: ['sync-phrase'] }, version: 'v1:1' })
      .mockResolvedValueOnce({ ok: true, version: 'v1:2' });

    const delSecond = renderQuickDataHarness();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(delSecond.getQuick().data.history).toContain(longDeleted);
    expect(delSecond.getQuick().data.history).toContain(longKeep);
    expect(delSecond.getQuick().data.sessionHistory['sess-1']).toContain(longDeleted);
    expect(delSecond.getQuick().data.phrases).toEqual(['sync-phrase', 'from-legacy-del-slot']);
  });

  it('retains scoped local-only entries and delete intent in memory across GET/409 when localStorage.setItem throws QuotaExceededError', async () => {
    const longQuota = 'Q'.repeat(505);
    const longQuota2 = 'R'.repeat(505);
    const conflictBody = JSON.stringify({
      error: 'version_conflict',
      data: { history: ['srv-msg'], sessionHistory: {}, commands: [], phrases: ['srv-p'] },
      version: 'v1:remote',
    });

    apiFetchMock
      .mockResolvedValueOnce({ data: { history: ['srv-msg'], sessionHistory: {}, commands: [], phrases: [] }, version: 'v1:0' })
      .mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409, body: conflictBody }))
      .mockResolvedValueOnce({ ok: true, version: 'v1:after-409' })
      .mockResolvedValueOnce({ data: { history: ['srv-msg'], sessionHistory: {}, commands: [], phrases: ['srv-p', 'quota-p'] }, version: 'v1:after-409' })
      .mockResolvedValueOnce({ data: { history: ['srv-msg'], sessionHistory: {}, commands: [], phrases: ['srv-p', 'quota-p'] }, version: 'v1:after-409' })
      .mockResolvedValueOnce({ data: { history: ['srv-msg'], sessionHistory: {}, commands: [], phrases: ['srv-p', 'quota-p'] }, version: 'v1:after-409' });

    const { getQuick, view } = renderQuickDataHarness();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });

    try {
      // 1. Record long entry under QuotaExceededError -> still retained through 409 rebase, PUT (omitted), and visibility GET!
      act(() => { getQuick().recordHistory(longQuota, 'sess-1'); });
      expect(getQuick().data.history).toContain(longQuota);
      expect(getQuick().data.sessionHistory['sess-1']).toContain(longQuota);

      act(() => { getQuick().addPhrase('quota-p'); });
      await act(async () => {
        vi.advanceTimersByTime(2100);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      const putCalls = apiFetchMock.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === 'PUT');
      expect(putCalls).toHaveLength(2);
      for (const call of putCalls) {
        const body = JSON.parse((call[1] as RequestInit).body as string) as { data: QuickData };
        expect(body.data.history).not.toContain(longQuota);
        expect(body.data.sessionHistory['sess-1'] ?? []).not.toContain(longQuota);
      }
      expect(getQuick().data.history).toContain(longQuota);

      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(getQuick().data.history).toContain(longQuota);

      // 2. Delete intent under QuotaExceededError -> stays deleted across GET refetch.
      act(() => { getQuick().removeHistory(longQuota); });
      expect(getQuick().data.history).not.toContain(longQuota);
      document.dispatchEvent(new Event('visibilitychange'));
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(getQuick().data.history).not.toContain(longQuota);

      // 3. Record longQuota2 under QuotaExceededError -> isolated away on auth switch to user-2.
      act(() => { getQuick().recordHistory(longQuota2, 'sess-1'); });
      expect(getQuick().data.history).toContain(longQuota2);

      view.unmount();
      setMockAuthIdentity('user-2');
      apiFetchMock.mockResolvedValueOnce({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] }, version: 'v1:u2' });
      const user2 = renderQuickDataHarness();
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(user2.getQuick().data.history).toEqual([]);
    } finally {
      setItemSpy.mockRestore();
    }
  });

  it('records entryId even on no-op removedAllTexts delete against uninitialized store and retains unmigrated pending slots on PUT 200 after QuotaExceededError', async () => {
    const scopeKey = 'https://im.test|user-1';
    const pendingPrefix = `imcodes.quick_data.pending:${encodeURIComponent(scopeKey)}:`;
    const localOnlyKey = `imcodes.quick_data.local_only:${encodeURIComponent(scopeKey)}`;
    const longResent = 'Z'.repeat(505);
    const longQuotaRecover = 'W'.repeat(505);

    // 1. Uninitialized local-only store + legacy pending holding ONLY removedAllTexts: [longResent] + synced short item.
    // First PUT fails (503) -> user re-sends longResent -> reloads -> second replay MUST NOT delete re-sent longResent while still syncing short item.
    localStorage.setItem(`${pendingPrefix}noop-del`, JSON.stringify({
      v: 3,
      entryId: 'noop-del:1',
      clientId: 'noop-del',
      scopeKey,
      updatedAt: 1000,
      baseline: { history: [], sessionHistory: {}, commands: [], phrases: [] },
      target: { history: ['short-sync-1'], sessionHistory: {}, commands: [], phrases: [] },
      removedAllTexts: [longResent],
    }));

    apiFetchMock
      .mockResolvedValueOnce({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] }, version: 'v1:0' })
      .mockRejectedValueOnce(new Error('503 Service Unavailable'));

    const firstMount = renderQuickDataHarness();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(localStorage.getItem(`${pendingPrefix}noop-del`)).not.toBeNull();

    // User re-records longResent after first no-op delete replay, then reloads.
    act(() => { firstMount.getQuick().recordHistory(longResent, 'sess-1'); });
    expect(firstMount.getQuick().data.history).toContain(longResent);

    firstMount.view.unmount();
    __simulateReloadForTests({ clientId: 'tab-after-resent' });
    apiFetchMock
      .mockResolvedValueOnce({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] }, version: 'v1:0' })
      .mockResolvedValueOnce({ ok: true, version: 'v1:1' });

    const secondMount = renderQuickDataHarness();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

    expect(secondMount.getQuick().data.history).toContain(longResent);
    expect(secondMount.getQuick().data.history).toContain('short-sync-1');
    const syncedPut = JSON.parse((apiFetchMock.mock.calls.at(-1)![1] as RequestInit).body as string) as { data: QuickData };
    expect(syncedPut.data.history).toEqual(['short-sync-1']);
    expect(localStorage.getItem(`${pendingPrefix}noop-del`)).toBeNull();

    // 2. Old pending slot holds unique durable copy of longQuotaRecover + synced item while setItem throws QuotaExceededError:
    // PUT 200 succeeds for synced item -> old slot MUST STAY on disk until quota recovers and disk local_only confirms migration.
    secondMount.view.unmount();
    localStorage.clear();
    __simulateReloadForTests({ clientId: 'tab-quota-legacy-1' });
    localStorage.setItem(`${pendingPrefix}legacy-quota`, JSON.stringify({
      v: 3,
      entryId: 'legacy-quota:1',
      clientId: 'legacy-quota',
      scopeKey,
      updatedAt: 2000,
      baseline: { history: [], sessionHistory: {}, commands: [], phrases: [] },
      target: {
        history: [longQuotaRecover, 'short-sync-2'],
        sessionHistory: { 'sess-1': [longQuotaRecover, 'short-sync-2'] },
        commands: [],
        phrases: ['quota-legacy-p'],
      },
    }));

    const originalSetItem = Storage.prototype.setItem;
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      k: string,
      v: string,
    ) {
      if (k.startsWith('imcodes.quick_data.local_only:')) {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      return originalSetItem.call(this, k, v);
    });

    apiFetchMock
      .mockResolvedValueOnce({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] }, version: 'v1:1' })
      .mockResolvedValueOnce({ ok: true, version: 'v1:2' });

    const quotaMount = renderQuickDataHarness();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

    // Current page shows longQuotaRecover AND PUT 200 synced short-sync-2;
    // legacy-quota:1 MUST be downgraded in-place to syncConfirmed local-only recovery record (zero sync items left!).
    expect(quotaMount.getQuick().data.history).toContain(longQuotaRecover);
    expect(quotaMount.getQuick().data.phrases).toContain('quota-legacy-p');
    const downgradedRaw = localStorage.getItem(`${pendingPrefix}legacy-quota`);
    expect(downgradedRaw).not.toBeNull();
    const downgraded = JSON.parse(downgradedRaw!) as { syncConfirmed?: boolean; target: QuickData };
    expect(downgraded.syncConfirmed).toBe(true);
    expect(downgraded.target.history).toEqual([longQuotaRecover]);
    expect(downgraded.target.phrases).toEqual([]);
    expect(localStorage.getItem(localOnlyKey)).toBeNull();

    // Another device deletes 'short-sync-2' on server; reload while local_only quota still throws MUST NOT revive 'short-sync-2'!
    quotaMount.view.unmount();
    __simulateReloadForTests({ clientId: 'tab-quota-legacy-deleted' });
    const putCountBeforeDeleteReload = apiFetchMock.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === 'PUT').length;
    apiFetchMock.mockResolvedValueOnce({
      data: { history: [], sessionHistory: {}, commands: [], phrases: ['quota-legacy-p'] },
      version: 'v1:deleted-by-other',
    });

    const deletedMount = renderQuickDataHarness();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    const putCountAfterDeleteReload = apiFetchMock.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === 'PUT').length;
    expect(putCountAfterDeleteReload).toBe(putCountBeforeDeleteReload);
    expect(deletedMount.getQuick().data.history).toEqual([longQuotaRecover]);
    expect(deletedMount.getQuick().data.sessionHistory['sess-1']).toEqual([longQuotaRecover]);
    expect(deletedMount.getQuick().data.history).not.toContain('short-sync-2');

    // Restore storage quota and reload -> longQuotaRecover recovers to disk local_only and legacy-quota:1 is cleaned up (still no PUT reviving short-sync-2).
    setItemSpy.mockRestore();
    deletedMount.view.unmount();
    __simulateReloadForTests({ clientId: 'tab-quota-legacy-2' });
    apiFetchMock.mockResolvedValueOnce({
      data: { history: [], sessionHistory: {}, commands: [], phrases: ['quota-legacy-p'] },
      version: 'v1:deleted-by-other',
    });

    const recoveredMount = renderQuickDataHarness();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(recoveredMount.getQuick().data.history).toEqual([longQuotaRecover]);
    expect(recoveredMount.getQuick().data.sessionHistory['sess-1']).toEqual([longQuotaRecover]);
    expect(localStorage.getItem(localOnlyKey)).not.toBeNull();
    expect(localStorage.getItem(`${pendingPrefix}legacy-quota`)).toBeNull();

    // 3. Also when ALL localStorage.setItem calls throw (pending slot itself cannot be rewritten either),
    // same-page visibility GET after another device deletes 'short-global' MUST NOT re-consolidate/revive 'short-global'.
    recoveredMount.view.unmount();
    localStorage.clear();
    __simulateReloadForTests({ clientId: 'tab-quota-global' });
    const longGlobal = 'G'.repeat(505);
    localStorage.setItem(`${pendingPrefix}global-quota`, JSON.stringify({
      v: 3,
      entryId: 'global-quota:1',
      clientId: 'global-quota',
      scopeKey,
      updatedAt: 3000,
      baseline: { history: [], sessionHistory: {}, commands: [], phrases: [] },
      target: { history: [longGlobal, 'short-global'], sessionHistory: { 'sess-1': [longGlobal, 'short-global'] }, commands: [], phrases: [] },
    }));

    const globalSetSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });
    try {
      apiFetchMock
        .mockResolvedValueOnce({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] }, version: 'v1:g0' })
        .mockResolvedValueOnce({ ok: true, version: 'v1:g1' })
        // After another device deletes 'short-global', visibility GET returns []
        .mockResolvedValueOnce({ data: { history: [], sessionHistory: {}, commands: [], phrases: [] }, version: 'v1:g2' });

      const globalMount = renderQuickDataHarness();
      await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      expect(globalMount.getQuick().data.history).toEqual([longGlobal, 'short-global']);

      const putsBeforeVis = apiFetchMock.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === 'PUT').length;
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

      const putsAfterVis = apiFetchMock.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === 'PUT').length;
      expect(putsAfterVis).toBe(putsBeforeVis);
      expect(globalMount.getQuick().data.history).toEqual([longGlobal]);
      expect(globalMount.getQuick().data.history).not.toContain('short-global');
    } finally {
      globalSetSpy.mockRestore();
    }
  });
});

describe('QuickInputPanel cross-device & shared-session sync revalidation', () => {
  const flushMicrotasks = async () => {
    await act(async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
  };

  beforeEach(() => {
    vi.useRealTimers();
    vi.useFakeTimers();
    apiFetchMock.mockReset();
    localStorage.clear();
    setMockAuthIdentity('participant-1', 'https://im.test');
    __resetQuickDataForTests();
  });

  afterEach(() => {
    cleanup();
    __resetQuickDataForTests();
    vi.useRealTimers();
  });

  it('revalidates on QuickInputPanel open, window focus, and WS reconnect while preserving unsaved local edits', async () => {
    const sharedSession = 'deck_shared_proj_brain';
    let serverSnapshot: QuickData = {
      history: ['old-12-01'],
      sessionHistory: { [sharedSession]: ['old-12-01'] },
      historyTimestamps: { 'old-12-01': 1000 },
      sessionHistoryTimestamps: { [sharedSession]: { 'old-12-01': 1000 } },
      commands: [],
      phrases: [],
    };
    let serverVersion = 'v1:0';
    let getCalls = 0;

    apiFetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/api/quick-data' && (!init?.method || init.method === 'GET')) {
        getCalls += 1;
        return Promise.resolve({ data: serverSnapshot, version: serverVersion });
      }
      if (url === '/api/quick-data' && init?.method === 'PUT') {
        const parsed = JSON.parse(String(init.body)) as { data: QuickData };
        serverSnapshot = parsed.data;
        serverVersion = `v1:${getCalls + 10}`;
        return Promise.resolve({ ok: true, version: serverVersion });
      }
      return Promise.resolve({ aliases: [] });
    });

    let quick!: ReturnType<typeof useQuickData>;
    function OpenPanelHarness({ open }: { open: boolean }) {
      quick = useQuickData();
      return (
        <QuickInputPanel
          open={open}
          onClose={() => {}}
          onSelect={() => {}}
          onSend={() => {}}
          agentType="claude-code"
          sessionName={sharedSession}
          data={quick.data}
          loaded={quick.loaded}
          onAddCommand={quick.addCommand}
          onAddPhrase={quick.addPhrase}
          onRemoveCommand={quick.removeCommand}
          onRemovePhrase={quick.removePhrase}
          onRemoveHistory={quick.removeHistory}
          onRemoveSessionHistory={quick.removeSessionHistory}
          onClearHistory={quick.clearHistory}
          onClearSessionHistory={quick.clearSessionHistory}
          quickOnly
        />
      );
    }

    const view = render(<OpenPanelHarness open={false} />);
    await flushMicrotasks();
    expect(quick.loaded).toBe(true);
    expect(getCalls).toBe(1);

    // Local device records an unsaved prompt (inside 2s debounce window) while Device A writes a newer entry
    vi.setSystemTime(1500);
    act(() => { quick.recordHistory('unsaved-local', sharedSession); });
    serverSnapshot = {
      history: ['from-device-A', 'old-12-01'],
      sessionHistory: { [sharedSession]: ['from-device-A', 'old-12-01'] },
      historyTimestamps: { 'from-device-A': 2000, 'old-12-01': 1000 },
      sessionHistoryTimestamps: { [sharedSession]: { 'from-device-A': 2000, 'old-12-01': 1000 } },
      commands: [],
      phrases: [],
    };
    serverVersion = 'v1:deviceA';

    // Opening QuickInputPanel MUST trigger invalidation and three-way rebase WITHOUT reload or visibilitychange
    view.rerender(<OpenPanelHarness open={true} />);
    await flushMicrotasks();
    expect(getCalls).toBe(2);
    expect(screen.getByText('from-device-A')).toBeTruthy();
    expect(screen.getByText('unsaved-local')).toBeTruthy();

    // Flush local save so debounce finishes cleanly
    await act(async () => {
      vi.advanceTimersByTime(2100);
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });

    // Another edit on Device A -> window focus must pull it
    serverSnapshot = {
      history: ['focus-synced', 'from-device-A', 'unsaved-local', 'old-12-01'],
      sessionHistory: { [sharedSession]: ['focus-synced', 'from-device-A', 'unsaved-local', 'old-12-01'] },
      historyTimestamps: { 'focus-synced': 3000, 'from-device-A': 2000, 'unsaved-local': 1500, 'old-12-01': 1000 },
      sessionHistoryTimestamps: { [sharedSession]: { 'focus-synced': 3000, 'from-device-A': 2000, 'unsaved-local': 1500, 'old-12-01': 1000 } },
      commands: [],
      phrases: [],
    };
    serverVersion = 'v1:focus';
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    act(() => { window.dispatchEvent(new Event('focus')); });
    await flushMicrotasks();
    expect(getCalls).toBe(3);
    expect(screen.getByText('focus-synced')).toBeTruthy();

    // Another edit while disconnected -> WS reconnect signal must pull it
    serverSnapshot = {
      ...serverSnapshot,
      history: ['reconnect-synced', ...serverSnapshot.history],
      sessionHistory: { [sharedSession]: ['reconnect-synced', ...serverSnapshot.sessionHistory[sharedSession]!] },
      historyTimestamps: { ...serverSnapshot.historyTimestamps, 'reconnect-synced': 4000 },
      sessionHistoryTimestamps: {
        [sharedSession]: { ...serverSnapshot.sessionHistoryTimestamps![sharedSession], 'reconnect-synced': 4000 },
      },
    };
    serverVersion = 'v1:reconnect';
    act(() => { notifyQuickDataReconnect(); });
    await flushMicrotasks();
    expect(getCalls).toBe(4);
    expect(screen.getByText('reconnect-synced')).toBeTruthy();
  });

  it('refreshes on WS quick_data.updated, ignores self-originated version echo, and defers mid-save updates safely', async () => {
    const sharedSubSession = 'deck_sub_participant_1';
    let serverSnapshot: QuickData = {
      history: ['initial-entry'],
      sessionHistory: { [sharedSubSession]: ['initial-entry'] },
      historyTimestamps: { 'initial-entry': 1000 },
      sessionHistoryTimestamps: { [sharedSubSession]: { 'initial-entry': 1000 } },
      commands: [],
      phrases: [],
    };
    let serverVersion = 'v1:10';
    let getCalls = 0;
    let releasePut: ((res: unknown) => void) | null = null;
    let holdNextPut = false;

    apiFetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/api/quick-data' && (!init?.method || init.method === 'GET')) {
        getCalls += 1;
        return Promise.resolve({ data: serverSnapshot, version: serverVersion });
      }
      if (url === '/api/quick-data' && init?.method === 'PUT') {
        const parsed = JSON.parse(String(init.body)) as { data: QuickData };
        const commit = () => {
          serverSnapshot = parsed.data;
          serverVersion = 'v1:self-11';
          return { ok: true, version: serverVersion };
        };
        if (holdNextPut) {
          holdNextPut = false;
          return new Promise((resolve) => {
            releasePut = (overrideRes?: unknown) => resolve(overrideRes ?? commit());
          });
        }
        return Promise.resolve(commit());
      }
      return Promise.resolve({ aliases: [] });
    });

    let quick!: ReturnType<typeof useQuickData>;
    function WsSyncHarness() {
      quick = useQuickData();
      return (
        <QuickInputPanel
          open={true}
          onClose={() => {}}
          onSelect={() => {}}
          onSend={() => {}}
          agentType="codex"
          sessionName={sharedSubSession}
          data={quick.data}
          loaded={quick.loaded}
          onAddCommand={quick.addCommand}
          onAddPhrase={quick.addPhrase}
          onRemoveCommand={quick.removeCommand}
          onRemovePhrase={quick.removePhrase}
          onRemoveHistory={quick.removeHistory}
          onRemoveSessionHistory={quick.removeSessionHistory}
          onClearHistory={quick.clearHistory}
          onClearSessionHistory={quick.clearSessionHistory}
          quickOnly
        />
      );
    }

    render(<WsSyncHarness />);
    await flushMicrotasks();
    expect(quick.loaded).toBe(true);
    const getsAfterMount = getCalls;

    // 1. Self-originated version echo -> zero extra GET
    act(() => { notifyQuickDataUpdatedFromServer('v1:10'); });
    await flushMicrotasks();
    expect(getCalls).toBe(getsAfterMount);

    // 2. Remote version arrived over WS -> immediately invalidates and shows new entry under shared sub-session
    serverSnapshot = {
      history: ['ws-from-other-device', 'initial-entry'],
      sessionHistory: { [sharedSubSession]: ['ws-from-other-device', 'initial-entry'] },
      historyTimestamps: { 'ws-from-other-device': 2000, 'initial-entry': 1000 },
      sessionHistoryTimestamps: { [sharedSubSession]: { 'ws-from-other-device': 2000, 'initial-entry': 1000 } },
      commands: [],
      phrases: [],
    };
    serverVersion = 'v1:remote-10b';
    act(() => { notifyQuickDataUpdatedFromServer('v1:remote-10b'); });
    await flushMicrotasks();
    expect(getCalls).toBe(getsAfterMount + 1);
    expect(screen.getByText('ws-from-other-device')).toBeTruthy();

    // 3. In-flight PUT self-echo arriving BEFORE HTTP response -> skipped cleanly once PUT resolves with matching version
    holdNextPut = true;
    vi.setSystemTime(3000);
    act(() => { quick.recordHistory('my-local-send', sharedSubSession); });
    act(() => { vi.advanceTimersByTime(2100); });
    expect(typeof releasePut).toBe('function');

    act(() => { notifyQuickDataUpdatedFromServer('v1:self-11'); });
    await act(async () => {
      releasePut!(undefined);
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(getCalls).toBe(getsAfterMount + 1);

    // 4. Different remote version arriving while PUT is in flight -> deferred GET runs after save settles
    holdNextPut = true;
    releasePut = null;
    vi.setSystemTime(4000);
    act(() => { quick.recordHistory('second-local-send', sharedSubSession); });
    act(() => { vi.advanceTimersByTime(2100); });
    expect(typeof releasePut).toBe('function');

    serverSnapshot = {
      history: ['newer-after-put', 'second-local-send', 'ws-from-other-device', 'initial-entry'],
      sessionHistory: { [sharedSubSession]: ['newer-after-put', 'second-local-send', 'ws-from-other-device', 'initial-entry'] },
      historyTimestamps: { 'newer-after-put': 5000, 'second-local-send': 4000, 'ws-from-other-device': 2000, 'initial-entry': 1000 },
      sessionHistoryTimestamps: {
        [sharedSubSession]: { 'newer-after-put': 5000, 'second-local-send': 4000, 'ws-from-other-device': 2000, 'initial-entry': 1000 },
      },
      commands: [],
      phrases: [],
    };
    act(() => { notifyQuickDataUpdatedFromServer('v1:newer-12'); });
    // Still 0 GETs mid-flight
    expect(getCalls).toBe(getsAfterMount + 1);
    serverVersion = 'v1:newer-12';
    await act(async () => {
      releasePut!({ ok: true, version: 'v1:self-12' });
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(getCalls).toBe(getsAfterMount + 2);
    expect(screen.getByText('newer-after-put')).toBeTruthy();
  });

  it('keeps >500-char local entries intact and preserves __proto__/canonical session keys during cross-device refresh', async () => {
    const longEntry = 'P'.repeat(505);
    let serverSnapshot: QuickData = {
      history: ['__proto__', 'constructor'],
      sessionHistory: Object.fromEntries([
        ['__proto__', ['proto-remote-1']],
        ['deck_shared_main', ['shared-remote-1']],
      ]),
      historyTimestamps: Object.fromEntries([['__proto__', 1000], ['constructor', 900]]),
      sessionHistoryTimestamps: Object.fromEntries([
        ['__proto__', Object.fromEntries([['proto-remote-1', 1000]])],
        ['deck_shared_main', Object.fromEntries([['shared-remote-1', 1000]])],
      ]),
      commands: [],
      phrases: [],
    };
    let serverVersion = 'v1:p0';

    apiFetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/api/quick-data' && (!init?.method || init.method === 'GET')) {
        return Promise.resolve({ data: serverSnapshot, version: serverVersion });
      }
      if (url === '/api/quick-data' && init?.method === 'PUT') {
        const parsed = JSON.parse(String(init.body)) as { data: QuickData };
        for (const h of parsed.data.history) expect(h.length).toBeLessThanOrEqual(500);
        serverSnapshot = parsed.data;
        serverVersion = 'v1:p2';
        return Promise.resolve({ ok: true, version: serverVersion });
      }
      return Promise.resolve({ aliases: [] });
    });

    let quick!: ReturnType<typeof useQuickData>;
    function ProtoHarness() {
      quick = useQuickData();
      return <div data-testid="proto-hist">{(Object.getOwnPropertyDescriptor(quick.data.sessionHistory, '__proto__')?.value as string[] | undefined)?.join(',') ?? ''}</div>;
    }

    render(<ProtoHarness />);
    await flushMicrotasks();
    expect(quick.loaded).toBe(true);
    expect(screen.getByTestId('proto-hist').textContent).toBe('proto-remote-1');

    // Mix >500 local-only entry and <=500 entry, then trigger remote WS update
    vi.setSystemTime(2000);
    act(() => {
      quick.recordHistory(longEntry, 'deck_shared_main');
      quick.recordHistory('short-sync', 'deck_shared_main');
    });
    await act(async () => {
      vi.advanceTimersByTime(2100);
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(quick.data.sessionHistory['deck_shared_main']).toContain(longEntry);
    expect(quick.data.sessionHistory['deck_shared_main']).toContain('short-sync');

    serverSnapshot = {
      ...serverSnapshot,
      history: ['proto-remote-2', ...serverSnapshot.history],
      sessionHistory: Object.fromEntries([
        ['__proto__', ['proto-remote-2', 'proto-remote-1']],
        ['deck_shared_main', serverSnapshot.sessionHistory['deck_shared_main'] ?? []],
      ]),
      historyTimestamps: Object.fromEntries([
        ...Object.entries(serverSnapshot.historyTimestamps ?? {}),
        ['proto-remote-2', 3000],
      ]),
      sessionHistoryTimestamps: Object.fromEntries([
        ['__proto__', Object.fromEntries([['proto-remote-2', 3000], ['proto-remote-1', 1000]])],
        ['deck_shared_main', serverSnapshot.sessionHistoryTimestamps?.['deck_shared_main'] ?? {}],
      ]),
    };
    serverVersion = 'v1:p3';
    act(() => { notifyQuickDataUpdatedFromServer('v1:p3'); });
    await flushMicrotasks();
    expect(screen.getByTestId('proto-hist').textContent).toBe('proto-remote-2,proto-remote-1');
    expect(quick.data.sessionHistory['deck_shared_main']).toContain(longEntry);
    expect(quick.data.sessionHistory['deck_shared_main']).toContain('short-sync');
  });

  it('revalidates after GET overlap when WS quick_data.updated arrives mid-fetch', async () => {
    let serverVersion = 'v1:overlap-1';
    let getCount = 0;
    let releaseFirstGet: ((res: { data: QuickData; version: string }) => void) | null = null;

    apiFetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/api/quick-data' && (!init?.method || init.method === 'GET')) {
        getCount += 1;
        if (getCount === 1) {
          return new Promise<{ data: QuickData; version: string }>((resolve) => {
            releaseFirstGet = resolve;
          });
        }
        return Promise.resolve({
          data: {
            history: ['from-v2-overlap'],
            sessionHistory: { deck_main: ['from-v2-overlap'] },
            historyTimestamps: { 'from-v2-overlap': 2000 },
            sessionHistoryTimestamps: { deck_main: { 'from-v2-overlap': 2000 } },
            commands: [],
            phrases: [],
          },
          version: 'v1:overlap-2',
        });
      }
      return Promise.resolve({ aliases: [] });
    });

    function OverlapHarness() {
      const quick = useQuickData();
      return (
        <QuickInputPanel
          open={true}
          onClose={vi.fn()}
          onSelect={vi.fn()}
          onSend={vi.fn()}
          agentType="claude-code-sdk"
          sessionName="deck_main"
          data={quick.data}
          loaded={quick.loaded}
          onAddCommand={quick.addCommand}
          onAddPhrase={quick.addPhrase}
          onRemoveCommand={quick.removeCommand}
          onRemovePhrase={quick.removePhrase}
          onRemoveHistory={quick.removeHistory}
          onRemoveSessionHistory={quick.removeSessionHistory}
          onClearHistory={quick.clearHistory}
          onClearSessionHistory={quick.clearSessionHistory}
        />
      );
    }

    render(<OverlapHarness />);
    await flushMicrotasks();
    expect(getCount).toBe(1);
    expect(typeof releaseFirstGet).toBe('function');

    // While GET #1 (older v1:overlap-1) is still in flight, WS announces v1:overlap-2
    act(() => {
      notifyQuickDataUpdatedFromServer('v1:overlap-2');
    });

    await act(async () => {
      releaseFirstGet!({
        data: {
          history: ['stale-v1'],
          sessionHistory: { deck_main: ['stale-v1'] },
          historyTimestamps: { 'stale-v1': 1000 },
          sessionHistoryTimestamps: { deck_main: { 'stale-v1': 1000 } },
          commands: [],
          phrases: [],
        },
        version: serverVersion,
      });
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });

    expect(getCount).toBe(2);
    expect(screen.getByText('from-v2-overlap')).toBeTruthy();
  });

  it('preserves remote update when own PUT WS echo arrives out-of-order first and skips redundant GET on single own echo', async () => {
    let getCalls = 0;
    let releasePut: ((res: { ok: boolean; version: string }) => void) | null = null;
    let serverSnapshot: QuickData = {
      history: ['base-entry'],
      sessionHistory: { deck_main: ['base-entry'] },
      historyTimestamps: { 'base-entry': 1000 },
      sessionHistoryTimestamps: { deck_main: { 'base-entry': 1000 } },
      commands: [],
      phrases: [],
    };
    let serverVersion = 'v1:base';

    apiFetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/api/quick-data' && (!init?.method || init.method === 'GET')) {
        getCalls += 1;
        return Promise.resolve({ data: serverSnapshot, version: serverVersion });
      }
      if (url === '/api/quick-data' && init?.method === 'PUT') {
        return new Promise<{ ok: boolean; version: string }>((resolve) => {
          releasePut = resolve;
        });
      }
      return Promise.resolve({ aliases: [] });
    });

    let quick!: ReturnType<typeof useQuickData>;
    function OutOfOrderHarness() {
      quick = useQuickData();
      return (
        <QuickInputPanel
          open={true}
          onClose={vi.fn()}
          onSelect={vi.fn()}
          onSend={vi.fn()}
          agentType="claude-code-sdk"
          sessionName="deck_main"
          data={quick.data}
          loaded={quick.loaded}
          onAddCommand={quick.addCommand}
          onAddPhrase={quick.addPhrase}
          onRemoveCommand={quick.removeCommand}
          onRemovePhrase={quick.removePhrase}
          onRemoveHistory={quick.removeHistory}
          onRemoveSessionHistory={quick.removeSessionHistory}
          onClearHistory={quick.clearHistory}
          onClearSessionHistory={quick.clearSessionHistory}
        />
      );
    }

    render(<OutOfOrderHarness />);
    await flushMicrotasks();
    expect(quick.loaded).toBe(true);
    const initialGets = getCalls;

    // 1. Single own echo arriving BEFORE HTTP PUT resolves -> zero extra GETs
    vi.setSystemTime(2000);
    act(() => { quick.recordHistory('own-only-1', 'deck_main'); });
    act(() => { vi.advanceTimersByTime(2100); });
    expect(typeof releasePut).toBe('function');
    act(() => { notifyQuickDataUpdatedFromServer('v1:own-only'); });
    await act(async () => {
      releasePut!({ ok: true, version: 'v1:own-only' });
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(getCalls).toBe(initialGets);

    // Single own echo arriving AFTER HTTP PUT resolves -> zero extra GETs
    act(() => { notifyQuickDataUpdatedFromServer('v1:own-only'); });
    await flushMicrotasks();
    expect(getCalls).toBe(initialGets);

    // 2. Out-of-order remote update (v1:remote-b) followed by own WS echo (v1:self-b) BEFORE HTTP PUT response
    releasePut = null;
    vi.setSystemTime(3000);
    act(() => { quick.recordHistory('own-before-remote', 'deck_main'); });
    act(() => { vi.advanceTimersByTime(2100); });
    expect(typeof releasePut).toBe('function');

    serverSnapshot = {
      history: ['from-remote-b', 'own-before-remote', 'base-entry'],
      sessionHistory: { deck_main: ['from-remote-b', 'own-before-remote', 'base-entry'] },
      historyTimestamps: { 'from-remote-b': 4000, 'own-before-remote': 3000, 'base-entry': 1000 },
      sessionHistoryTimestamps: {
        deck_main: { 'from-remote-b': 4000, 'own-before-remote': 3000, 'base-entry': 1000 },
      },
      commands: [],
      phrases: [],
    };
    serverVersion = 'v1:remote-b';

    act(() => {
      notifyQuickDataUpdatedFromServer('v1:remote-b');
      notifyQuickDataUpdatedFromServer('v1:self-b');
    });

    await act(async () => {
      releasePut!({ ok: true, version: 'v1:self-b' });
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });

    expect(getCalls).toBe(initialGets + 1);
    expect(screen.getByText('from-remote-b')).toBeTruthy();
  });

  it('recovers after initial GET failure on WebSocket open/reconnect while preserving pre-hydration edits', async () => {
    let failInitialGet = true;
    let getCalls = 0;

    apiFetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/api/quick-data' && (!init?.method || init.method === 'GET')) {
        getCalls += 1;
        if (failInitialGet) {
          return Promise.reject(new Error('network_offline'));
        }
        return Promise.resolve({
          data: {
            history: ['remote-during-outage'],
            sessionHistory: { deck_main: ['remote-during-outage'] },
            historyTimestamps: { 'remote-during-outage': 2000 },
            sessionHistoryTimestamps: { deck_main: { 'remote-during-outage': 2000 } },
            commands: [],
            phrases: [],
          },
          version: 'v1:recovered',
        });
      }
      if (url === '/api/quick-data' && init?.method === 'PUT') {
        return Promise.resolve({ ok: true, version: 'v1:after-merge' });
      }
      return Promise.resolve({ aliases: [] });
    });

    let quick!: ReturnType<typeof useQuickData>;
    function OfflineRecoveryHarness() {
      quick = useQuickData();
      return (
        <QuickInputPanel
          open={true}
          onClose={vi.fn()}
          onSelect={vi.fn()}
          onSend={vi.fn()}
          agentType="claude-code-sdk"
          sessionName="deck_main"
          data={quick.data}
          loaded={quick.loaded}
          onAddCommand={quick.addCommand}
          onAddPhrase={quick.addPhrase}
          onRemoveCommand={quick.removeCommand}
          onRemovePhrase={quick.removePhrase}
          onRemoveHistory={quick.removeHistory}
          onRemoveSessionHistory={quick.removeSessionHistory}
          onClearHistory={quick.clearHistory}
          onClearSessionHistory={quick.clearSessionHistory}
        />
      );
    }

    render(<OfflineRecoveryHarness />);
    await flushMicrotasks();
    expect(getCalls).toBe(1);

    // Record local edit before initial server hydration succeeded
    vi.setSystemTime(1500);
    act(() => { quick.recordHistory('offline-local-prompt', 'deck_main'); });
    await flushMicrotasks();
    expect(screen.getByText('offline-local-prompt')).toBeTruthy();

    // Network comes back and WS opens (even with isReconnect: false because initial boot failed)
    failInitialGet = false;
    await act(async () => {
      notifyQuickDataReconnect({ isReconnect: false });
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });

    expect(getCalls).toBe(2);
    expect(screen.getByText('remote-during-outage')).toBeTruthy();
    expect(screen.getByText('offline-local-prompt')).toBeTruthy();
  });

  it('retries after older GET fails when initial open, reconnect, or remote update arrived mid-fetch without adding GETs on clean boot', async () => {
    // Part A: clean boot — initial WS open (isReconnect: false) during succeeding GET #1 triggers 0 extra GETs
    let getCalls = 0;
    let releaseGet: ((res: { data: QuickData; version: string }) => void) | null = null;
    let rejectGet: ((err: Error) => void) | null = null;

    apiFetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/api/quick-data' && (!init?.method || init.method === 'GET')) {
        getCalls += 1;
        if (getCalls === 1) {
          return new Promise<{ data: QuickData; version: string }>((resolve) => {
            releaseGet = resolve;
          });
        }
        if (getCalls === 2) {
          return new Promise<{ data: QuickData; version: string }>((_, reject) => {
            rejectGet = reject;
          });
        }
        return Promise.resolve({
          data: {
            history: [`recovered-get-${getCalls}`],
            sessionHistory: { deck_main: [`recovered-get-${getCalls}`] },
            historyTimestamps: { [`recovered-get-${getCalls}`]: 5000 },
            sessionHistoryTimestamps: { deck_main: { [`recovered-get-${getCalls}`]: 5000 } },
            commands: [],
            phrases: [],
          },
          version: `v1:rec-${getCalls}`,
        });
      }
      return Promise.resolve({ aliases: [] });
    });

    function BootHarness() {
      const quick = useQuickData();
      return (
        <QuickInputPanel
          open={true}
          onClose={vi.fn()}
          onSelect={vi.fn()}
          onSend={vi.fn()}
          agentType="claude-code-sdk"
          sessionName="deck_main"
          data={quick.data}
          loaded={quick.loaded}
          onAddCommand={quick.addCommand}
          onAddPhrase={quick.addPhrase}
          onRemoveCommand={quick.removeCommand}
          onRemovePhrase={quick.removePhrase}
          onRemoveHistory={quick.removeHistory}
          onRemoveSessionHistory={quick.removeSessionHistory}
          onClearHistory={quick.clearHistory}
          onClearSessionHistory={quick.clearSessionHistory}
        />
      );
    }

    const view1 = render(<BootHarness />);
    await flushMicrotasks();
    expect(getCalls).toBe(1);
    act(() => { notifyQuickDataReconnect({ isReconnect: false }); });
    await act(async () => {
      releaseGet!({
        data: { history: ['clean-boot'], sessionHistory: { deck_main: ['clean-boot'] }, commands: [], phrases: [] },
        version: 'v1:clean',
      });
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(getCalls).toBe(1);
    expect(screen.getByText('clean-boot')).toBeTruthy();
    view1.unmount();

    // Part B: GET in flight -> mid-fetch initial open (isReconnect: false), reconnect (true), or WS remote update -> older GET FAILS -> retries immediately
    const scenarios: Array<() => void> = [
      () => notifyQuickDataReconnect({ isReconnect: false }),
      () => notifyQuickDataReconnect({ isReconnect: true }),
      () => notifyQuickDataUpdatedFromServer('v1:remote-mid-fail'),
    ];
    for (const [idx, triggerMidFetch] of scenarios.entries()) {
      __resetQuickDataForTests();
      let scenarioGets = 0;
      let rejectFirst!: (err: Error) => void;
      apiFetchMock.mockImplementation((url: string, init?: RequestInit) => {
        if (url === '/api/quick-data' && (!init?.method || init.method === 'GET')) {
          scenarioGets += 1;
          if (scenarioGets === 1) {
            return new Promise((_, reject) => { rejectFirst = reject; });
          }
          return Promise.resolve({
            data: {
              history: [`recovered-scenario-${idx}`],
              sessionHistory: { deck_main: [`recovered-scenario-${idx}`] },
              historyTimestamps: { [`recovered-scenario-${idx}`]: 6000 },
              sessionHistoryTimestamps: { deck_main: { [`recovered-scenario-${idx}`]: 6000 } },
              commands: [],
              phrases: [],
            },
            version: `v1:scenario-${idx}`,
          });
        }
        return Promise.resolve({ aliases: [] });
      });

      const v = render(<BootHarness />);
      await flushMicrotasks();
      expect(scenarioGets).toBe(1);
      act(() => { triggerMidFetch(); });
      await act(async () => {
        rejectFirst(new Error('transient_older_get_failure'));
        for (let i = 0; i < 8; i += 1) await Promise.resolve();
      });
      expect(scenarioGets).toBe(2);
      expect(screen.getByText(`recovered-scenario-${idx}`)).toBeTruthy();
      v.unmount();
    }
  });

  it('preserves pre-hydration local short edits across failed GET, two-pass coalesced GET, and subsequent reconnect 3rd GET before saving without needing another send', async () => {
    let getCount = 0;
    let rejectFirstGet: ((err: Error) => void) | null = null;
    let releaseSecondGet: ((res: { data: QuickData; version: string }) => void) | null = null;
    const putCalls: Array<{ data: QuickData; expectedVersion?: string }> = [];

    apiFetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/api/quick-data' && (!init?.method || init.method === 'GET')) {
        getCount += 1;
        if (getCount === 1) {
          return new Promise<{ data: QuickData; version: string }>((_, reject) => {
            rejectFirstGet = reject;
          });
        }
        if (getCount === 2) {
          return new Promise<{ data: QuickData; version: string }>((resolve) => {
            releaseSecondGet = resolve;
          });
        }
        if (getCount === 3) {
          return Promise.resolve({
            data: {
              history: ['remote-v2-entry'],
              sessionHistory: { deck_main: ['remote-v2-entry'] },
              historyTimestamps: { 'remote-v2-entry': 2000 },
              sessionHistoryTimestamps: { deck_main: { 'remote-v2-entry': 2000 } },
              commands: [],
              phrases: [],
            },
            version: 'v1:two-pass-2',
          });
        }
        return Promise.resolve({
          data: {
            history: ['remote-v3-entry', 'remote-v2-entry'],
            sessionHistory: { deck_main: ['remote-v3-entry', 'remote-v2-entry'] },
            historyTimestamps: { 'remote-v3-entry': 3000, 'remote-v2-entry': 2000 },
            sessionHistoryTimestamps: { deck_main: { 'remote-v3-entry': 3000, 'remote-v2-entry': 2000 } },
            commands: [],
            phrases: [],
          },
          version: 'v1:three-pass-3',
        });
      }
      if (url === '/api/quick-data' && init?.method === 'PUT') {
        const parsed = JSON.parse(String(init.body)) as { data: QuickData; expectedVersion?: string };
        putCalls.push(parsed);
        return Promise.resolve({ ok: true, version: 'v1:after-auto-put' });
      }
      return Promise.resolve({ aliases: [] });
    });

    let quick!: ReturnType<typeof useQuickData>;
    function PreHydrationTwoPassHarness() {
      quick = useQuickData();
      return (
        <QuickInputPanel
          open={true}
          onClose={vi.fn()}
          onSelect={vi.fn()}
          onSend={vi.fn()}
          agentType="claude-code-sdk"
          sessionName="deck_main"
          data={quick.data}
          loaded={quick.loaded}
          onAddCommand={quick.addCommand}
          onAddPhrase={quick.addPhrase}
          onRemoveCommand={quick.removeCommand}
          onRemovePhrase={quick.removePhrase}
          onRemoveHistory={quick.removeHistory}
          onRemoveSessionHistory={quick.removeSessionHistory}
          onClearHistory={quick.clearHistory}
          onClearSessionHistory={quick.clearSessionHistory}
        />
      );
    }

    render(<PreHydrationTwoPassHarness />);
    await flushMicrotasks();
    expect(getCount).toBe(1);

    // Record local short message while initial GET #1 is still in flight, then fail GET #1 -> 0 PUTs while offline
    vi.setSystemTime(1500);
    act(() => { quick.recordHistory('local-pre-hydrate-short', 'deck_main'); });
    await act(async () => {
      rejectFirstGet!(new Error('offline_first_get'));
      vi.advanceTimersByTime(2500);
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(putCalls).toHaveLength(0);
    expect(screen.getByText('local-pre-hydrate-short')).toBeTruthy();

    // WS open recovers -> starts GET #2, overlapped mid-fetch by WS 'v1:two-pass-2' -> runs coalesced pass 2 (GET #3)
    act(() => { notifyQuickDataReconnect({ isReconnect: false }); });
    await flushMicrotasks();
    expect(getCount).toBe(2);
    act(() => { notifyQuickDataUpdatedFromServer('v1:two-pass-2'); });
    await act(async () => {
      releaseSecondGet!({
        data: {
          history: ['stale-v1-entry'],
          sessionHistory: { deck_main: ['stale-v1-entry'] },
          historyTimestamps: { 'stale-v1-entry': 1000 },
          sessionHistoryTimestamps: { deck_main: { 'stale-v1-entry': 1000 } },
          commands: [],
          phrases: [],
        },
        version: 'v1:two-pass-1',
      });
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });

    expect(getCount).toBe(3);
    expect(screen.getByText('remote-v2-entry')).toBeTruthy();
    expect(screen.getByText('local-pre-hydrate-short')).toBeTruthy();

    // Before ANY further local send and before debounce PUT fires, trigger an independent reconnect GET #4
    await act(async () => {
      notifyQuickDataReconnect({ isReconnect: true });
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });

    expect(getCount).toBe(4);
    expect(screen.getByText('remote-v3-entry')).toBeTruthy();
    expect(screen.getByText('remote-v2-entry')).toBeTruthy();
    expect(screen.getByText('local-pre-hydrate-short')).toBeTruthy();

    // Without sending another message, advancing debounce fires PUT cleanly against expectedVersion v1:three-pass-3
    await act(async () => {
      vi.advanceTimersByTime(2100);
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });

    expect(putCalls).toHaveLength(1);
    expect(putCalls[0]!.expectedVersion).toBe('v1:three-pass-3');
    expect(putCalls[0]!.data.sessionHistory['deck_main']).toContain('local-pre-hydrate-short');
    expect(putCalls[0]!.data.sessionHistory['deck_main']).toContain('remote-v3-entry');
    expect(putCalls[0]!.data.sessionHistory['deck_main']).toContain('remote-v2-entry');
  });

  it('does not trigger extra PUT on empty hydration or >500-char local-only pre-hydration edits', async () => {
    const oversized = 'Z'.repeat(505);
    let releaseFirstGet: ((res: { data: QuickData; version: string }) => void) | null = null;
    let putCount = 0;

    apiFetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/api/quick-data' && (!init?.method || init.method === 'GET')) {
        return new Promise<{ data: QuickData; version: string }>((resolve) => {
          releaseFirstGet = resolve;
        });
      }
      if (url === '/api/quick-data' && init?.method === 'PUT') {
        putCount += 1;
        return Promise.resolve({ ok: true, version: 'v1:unexpected' });
      }
      return Promise.resolve({ aliases: [] });
    });

    let quick!: ReturnType<typeof useQuickData>;
    function OversizedPreHydrationHarness() {
      quick = useQuickData();
      return (
        <QuickInputPanel
          open={true}
          onClose={vi.fn()}
          onSelect={vi.fn()}
          onSend={vi.fn()}
          agentType="claude-code-sdk"
          sessionName="deck_main"
          data={quick.data}
          loaded={quick.loaded}
          onAddCommand={quick.addCommand}
          onAddPhrase={quick.addPhrase}
          onRemoveCommand={quick.removeCommand}
          onRemovePhrase={quick.removePhrase}
          onRemoveHistory={quick.removeHistory}
          onRemoveSessionHistory={quick.removeSessionHistory}
          onClearHistory={quick.clearHistory}
          onClearSessionHistory={quick.clearSessionHistory}
        />
      );
    }

    render(<OversizedPreHydrationHarness />);
    await flushMicrotasks();

    act(() => { quick.recordHistory(oversized, 'deck_main'); });
    await act(async () => {
      releaseFirstGet!({
        data: { history: ['remote-clean'], sessionHistory: { deck_main: ['remote-clean'] }, commands: [], phrases: [] },
        version: 'v1:clean-local-only',
      });
      vi.advanceTimersByTime(2500);
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });

    expect(putCount).toBe(0);
    expect(screen.getByText('remote-clean')).toBeTruthy();
    expect(screen.getByTitle(oversized)).toBeTruthy();
  });

  it('sets uniform desktop height across all tabs while preserving maxHeight and quickOnly compact sizing', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
    const anchor = document.createElement('div');
    anchor.getBoundingClientRect = () => ({
      x: 248, y: 0, top: 700, left: 248, right: 328, bottom: 728, width: 80, height: 28,
      toJSON() { return {}; },
    } as DOMRect);

    const { unmount } = render(
      <QuickInputPanel
        open
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onSend={vi.fn()}
        agentType="claude-code"
        sessionName="session-a"
        data={{ history: [], sessionHistory: {}, commands: [], phrases: [] }}
        loaded
        onAddCommand={vi.fn()}
        onAddPhrase={vi.fn()}
        onRemoveCommand={vi.fn()}
        onRemovePhrase={vi.fn()}
        onRemoveHistory={vi.fn()}
        onRemoveSessionHistory={vi.fn()}
        onClearHistory={vi.fn()}
        onClearSessionHistory={vi.fn()}
        onInsertSkill={vi.fn()}
        machines={[{ id: 'm1', name: 'm1', online: true } as never]}
        anchorRef={{ current: anchor }}
      />,
    );

    const panel = document.querySelector('.qp') as HTMLElement;
    expect(panel.classList.contains('is-quick-only')).toBe(false);
    // Math.floor(844 * 0.74) = 624, availableHeight = 688 -> uniform height 624px
    expect(panel.style.height).toBe('624px');
    expect(panel.style.maxHeight).toBe('688px');

    for (const tabBtn of Array.from(document.querySelectorAll('.qp-tab'))) {
      fireEvent.click(tabBtn);
      expect(panel.style.height).toBe('624px');
      expect(panel.style.maxHeight).toBe('688px');
    }
    unmount();

    // quickOnly omits fixed inline height and adds is-quick-only
    const { unmount: unmountQuickOnly } = render(
      <QuickInputPanel
        open
        quickOnly
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onSend={vi.fn()}
        agentType="claude-code"
        sessionName="session-a"
        data={{ history: [], sessionHistory: {}, commands: [], phrases: [] }}
        loaded
        onAddCommand={vi.fn()}
        onAddPhrase={vi.fn()}
        onRemoveCommand={vi.fn()}
        onRemovePhrase={vi.fn()}
        onRemoveHistory={vi.fn()}
        onRemoveSessionHistory={vi.fn()}
        onClearHistory={vi.fn()}
        onClearSessionHistory={vi.fn()}
        anchorRef={{ current: anchor }}
      />,
    );
    const quickOnlyPanel = document.querySelector('.qp') as HTMLElement;
    expect(quickOnlyPanel.classList.contains('is-quick-only')).toBe(true);
    expect(quickOnlyPanel.style.height).toBe('');
    expect(quickOnlyPanel.style.maxHeight).toBe('688px');
    unmountQuickOnly();

    // Short viewport / cramped trigger space: height never exceeds maxHeight (availableHeight < 240)
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 300 });
    anchor.getBoundingClientRect = () => ({
      x: 248, y: 0, top: 152, left: 248, right: 328, bottom: 180, width: 80, height: 28,
      toJSON() { return {}; },
    } as DOMRect);
    render(
      <QuickInputPanel
        open
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onSend={vi.fn()}
        agentType="claude-code"
        sessionName="session-a"
        data={{ history: [], sessionHistory: {}, commands: [], phrases: [] }}
        loaded
        onAddCommand={vi.fn()}
        onAddPhrase={vi.fn()}
        onRemoveCommand={vi.fn()}
        onRemovePhrase={vi.fn()}
        onRemoveHistory={vi.fn()}
        onRemoveSessionHistory={vi.fn()}
        onClearHistory={vi.fn()}
        onClearSessionHistory={vi.fn()}
        anchorRef={{ current: anchor }}
      />,
    );
    const crampedPanel = document.querySelector('.qp') as HTMLElement;
    // rawAbove = 140 (< 200) -> opens below; rawBelow = 300 - 180 - 12 = 108 -> availableBelow = 120
    expect(crampedPanel.style.maxHeight).toBe('120px');
    expect(crampedPanel.style.height).toBe('120px');
  });
});
