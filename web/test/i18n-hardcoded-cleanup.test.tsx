/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { h } from 'preact';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async () => {
  const { default: i18next } = await import('i18next');
  return {
    initReactI18next: { type: '3rdParty', init: () => {} },
    useTranslation: () => ({
      t: (key: string, opts?: Record<string, unknown>) => i18next.t(key, opts),
      i18n: i18next,
    }),
  };
});

const termMockState = vi.hoisted(() => ({
  onScrollCb: null as null | (() => void),
  activeBuffer: { viewportY: 0, baseY: 0, length: 0 },
}));

vi.mock('xterm', () => {
  class MockTerminal {
    options: Record<string, unknown> = {};
    cols = 80;
    rows = 24;
    buffer = { active: termMockState.activeBuffer };
    loadAddon = vi.fn();
    open = vi.fn();
    dispose = vi.fn();
    onData = vi.fn(() => ({ dispose: vi.fn() }));
    onScroll = vi.fn((cb: () => void) => {
      termMockState.onScrollCb = cb;
      return { dispose: vi.fn() };
    });
    onResize = vi.fn(() => ({ dispose: vi.fn() }));
    attachCustomKeyEventHandler = vi.fn();
    write = vi.fn((_data: unknown, cb?: () => void) => cb?.());
    scrollToBottom = vi.fn();
    clear = vi.fn();
    focus = vi.fn();
    refresh = vi.fn();
  }
  return { Terminal: MockTerminal };
});

vi.mock('@xterm/addon-fit', () => {
  class MockFitAddon {
    fit = vi.fn();
    proposeDimensions = vi.fn(() => ({ cols: 80, rows: 24 }));
    dispose = vi.fn();
  }
  return { FitAddon: MockFitAddon };
});

vi.mock('@xterm/addon-web-links', () => {
  class MockWebLinksAddon {
    dispose = vi.fn();
  }
  return { WebLinksAddon: MockWebLinksAddon };
});

vi.mock('../src/components/ChatView.js', () => ({
  ChatView: () => <div style={{ height: '1200px' }}>chat</div>,
}));

vi.mock('../src/components/FileEditor.js', () => ({
  FileEditor: () => null,
  FileEditorContent: () => null,
}));

vi.mock('../src/components/file-editor-lazy.js', () => ({
  FileEditor: () => null,
  FileEditorContent: () => null,
}));

vi.mock('../src/components/FilePreviewPane.js', () => ({
  default: () => null,
}));

vi.mock('../src/components/QuickInputPanel.js', () => ({
  QuickInputPanel: () => null,
  EMPTY_QUICK_DATA: { history: [], sessionHistory: {}, commands: [], phrases: [] },
  getNavigableHistory: () => [],
}));

vi.mock('../src/components/VoiceOverlay.js', () => ({
  VoiceOverlay: () => null,
}));

vi.mock('../src/components/VoiceInput.js', () => ({
  isAvailable: () => false,
}));

vi.mock('../src/components/AtPicker.js', () => ({
  AtPicker: () => null,
}));

vi.mock('../src/components/P2pConfigPanel.js', () => ({
  P2pConfigPanel: () => null,
}));

vi.mock('../src/components/p2p-combos.js', () => ({
  useP2pCustomCombos: () => ({ allCombos: { presets: [], custom: [] } }),
}));

vi.mock('../src/hooks/useTimeline.js', () => ({
  requestActiveTimelineRefreshAfterUserAction: vi.fn(),
  forgetIncognitoTimelineSessions: vi.fn(),
  registerIncognitoTimelineSession: vi.fn(),
  useTimeline: () => ({
    events: [{ type: 'assistant.text', payload: { text: 'hello' } }],
    refreshing: false,
    addOptimisticUserMessage: vi.fn(),
    markOptimisticFailed: vi.fn(),
    retryOptimisticMessage: vi.fn(),
  }),
}));

const apiMocks = vi.hoisted(() => ({
  listSubSessions: vi.fn().mockResolvedValue([]),
  createSubSession: vi.fn(),
  patchSubSession: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api.js')>();
  return {
    ...actual,
    listSubSessions: apiMocks.listSubSessions,
    createSubSession: apiMocks.createSubSession,
    patchSubSession: apiMocks.patchSubSession,
    listDocsSharedWithMe: vi.fn().mockResolvedValue([]),
  };
});

import i18n from '../src/i18n/index.js';
import { SUPPORTED_LOCALES } from '../src/i18n/locales/index.js';
import { MobileControls } from '../src/components/MobileControls.js';
import { TerminalView } from '../src/components/TerminalView.js';
import { SubSessionCard } from '../src/components/SubSessionCard.js';
import { FileBrowser } from '../src/components/FileBrowser.js';
import { LocalWebPreviewPanel } from '../src/components/LocalWebPreviewPanel.js';
import { SessionControls } from '../src/components/SessionControls.js';
import { useSubSessions, type SubSession } from '../src/hooks/useSubSessions.js';

const WEB_ROOT = process.cwd().endsWith('/web') ? process.cwd() : join(process.cwd(), 'web');

function readPath(value: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((current, key) => (
    current && typeof current === 'object' ? (current as Record<string, unknown>)[key] : undefined
  ), value);
}

function collectKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const p = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectKeys(v as Record<string, unknown>, p));
    } else {
      keys.push(p);
    }
  }
  return keys;
}

function makeWs() {
  return {
    connected: true,
    onMessage: vi.fn(() => () => {}),
    send: vi.fn(),
    sendSessionCommand: vi.fn(),
    sendSessionCommandUrgent: vi.fn(),
    sendInput: vi.fn(),
    sendSnapshotRequest: vi.fn(),
    onTerminalRaw: vi.fn(() => () => {}),
    onTerminalDiff: vi.fn(() => () => {}),
    subSessionRebuildAll: vi.fn(),
    subSessionStart: vi.fn(),
    fsListDir: vi.fn(() => 'req-1'),
    forgetOwnedDataRequest: vi.fn(),
  };
}

describe('web i18n hardcoded cleanup', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
    termMockState.onScrollCb = null;
    termMockState.activeBuffer.viewportY = 0;
    termMockState.activeBuffer.baseY = 0;
    termMockState.activeBuffer.length = 0;
    Object.defineProperty(window, 'innerWidth', { value: 1280, writable: true, configurable: true });
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    if (!HTMLElement.prototype.scrollIntoView) {
      HTMLElement.prototype.scrollIntoView = vi.fn();
    }
  });

  afterEach(async () => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    delete (window as unknown as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
    await i18n.changeLanguage('en');
  });

  it('maintains 7-locale key parity and interpolates session.create_failed cleanly in every locale', async () => {
    const enJson = JSON.parse(readFileSync(join(WEB_ROOT, 'src/i18n/locales/en.json'), 'utf8')) as Record<string, unknown>;
    const enKeys = new Set(collectKeys(enJson));

    const targetKeys = [
      'common.send',
      'session.stop_plain',
      'session.send_message_placeholder',
      'session.composer_resize_top_edge_aria',
      'session.message_input_aria',
      'session.create_failed',
      'p2p.discussions.scroll_bottom',
      'file_browser.go_up',
      'remote_desktop.expand_toolbar',
      'remote_desktop.collapse_toolbar',
      'openspec.changes_title',
    ];

    for (const locale of SUPPORTED_LOCALES) {
      const json = JSON.parse(readFileSync(join(WEB_ROOT, 'src/i18n/locales', `${locale}.json`), 'utf8')) as Record<string, unknown>;
      const locKeys = new Set(collectKeys(json));
      expect([...enKeys].filter((k) => !locKeys.has(k)), `missing in ${locale}`).toEqual([]);
      expect([...locKeys].filter((k) => !enKeys.has(k)), `extra in ${locale}`).toEqual([]);

      for (const key of targetKeys) {
        const val = readPath(json, key);
        expect(typeof val, `${locale}:${key}`).toBe('string');
        expect((val as string).trim().length, `${locale}:${key}`).toBeGreaterThan(0);
      }

      await i18n.changeLanguage(locale);
      const formatted = i18n.t('session.create_failed', { error: 'boom' });
      expect(formatted, locale).toContain('boom');
      expect(formatted, locale).not.toMatch(/\{\{.*\}\}/);
    }
  });

  it('renders localized placeholder and button titles in MobileControls', async () => {
    for (const [locale, expected] of [
      ['en', { placeholder: 'Send message…', stop: 'Stop', send: 'Send' }],
      ['zh-CN', { placeholder: '发送消息…', stop: '停止', send: '发送' }],
    ] as const) {
      await i18n.changeLanguage(locale);
      render(
        <MobileControls
          sessions={['one', 'two']}
          activeSession="one"
          onSessionChange={vi.fn()}
          onSend={vi.fn()}
          onStop={vi.fn()}
        />,
      );
      expect(screen.getByPlaceholderText(expected.placeholder)).toBeTruthy();
      expect(screen.getByTitle(expected.stop)).toBeTruthy();
      expect(screen.getByTitle(expected.send)).toBeTruthy();
      cleanup();
    }
  });

  it('renders localized scroll-to-bottom title in TerminalView and SubSessionCard', async () => {
    for (const [locale, scrollLabel] of [
      ['en', 'Scroll to bottom'],
      ['zh-CN', '滚动到底部'],
    ] as const) {
      await i18n.changeLanguage(locale);
      const ws = makeWs();
      const { container } = render(
        <TerminalView sessionName="deck_test_brain" ws={ws as never} active={true} />,
      );
      termMockState.activeBuffer.viewportY = 5;
      termMockState.activeBuffer.baseY = 20;
      act(() => {
        termMockState.onScrollCb?.();
      });
      expect(container.querySelector('.term-scroll-bottom')?.getAttribute('title')).toBe(scrollLabel);
      cleanup();

      const sub: SubSession = {
        id: 'sub-1',
        serverId: 'srv-1',
        type: 'codex-sdk',
        shellBin: null,
        cwd: '/tmp/proj',
        label: 'worker',
        sessionName: 'deck_sub_worker',
        state: 'idle',
      };
      const card = render(
        <SubSessionCard
          sub={sub}
          ws={ws as never}
          connected={true}
          onClose={vi.fn()}
          onRestart={vi.fn()}
          onRename={vi.fn()}
          onDiff={vi.fn()}
          onHistory={vi.fn()}
        />,
      );
      const previewEl = card.container.querySelector('.subcard-preview') as HTMLDivElement;
      Object.defineProperty(previewEl, 'scrollHeight', { value: 600, configurable: true });
      Object.defineProperty(previewEl, 'clientHeight', { value: 200, configurable: true });
      Object.defineProperty(previewEl, 'scrollTop', { value: 0, writable: true, configurable: true });
      fireEvent.scroll(previewEl);
      expect(card.container.querySelector('.subcard-scroll-bottom')?.getAttribute('title')).toBe(scrollLabel);
      cleanup();
    }
  });

  it('renders localized Go up title in FileBrowser', async () => {
    for (const [locale, goUpLabel] of [
      ['en', 'Go up'],
      ['zh-CN', '返回上级'],
    ] as const) {
      await i18n.changeLanguage(locale);
      const ws = makeWs();
      const view = render(
        <FileBrowser ws={ws as never} mode="file-single" layout="panel" initialPath="/proj" />,
      );
      expect(view.getByTitle(goUpLabel)).toBeTruthy();
      cleanup();
    }
  });

  it('renders localized navigation and bookmark toolbar titles in LocalWebPreviewPanel', async () => {
    document.cookie = 'rcc_csrf=test-csrf';
    for (const [locale, expected] of [
      ['en', { back: 'Back', forward: 'Forward', bookmarks: 'Bookmarks' }],
      ['zh-CN', { back: '后退', forward: '前进', bookmarks: '收藏夹' }],
    ] as const) {
      await i18n.changeLanguage(locale);
      vi.stubGlobal('fetch', vi.fn(async () => new Response(
        JSON.stringify({
          ok: true,
          ticket: 't-1',
          serverId: 'srv-1',
          port: 3000,
          wsPath: '/api/server/srv-1/tcp-tunnel',
          expiresAt: Date.now() + 60_000,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )));
      (window as unknown as { __IMCODES_PC_APP__: unknown }).__IMCODES_PC_APP__ = {
        isElectron: true,
        localTunnel: {
          open: vi.fn(async () => ({ tunnelId: 'tun-1', localPort: 45121 })),
          close: vi.fn(async () => true),
          closeAll: vi.fn(async () => true),
          navigate: vi.fn(async () => true),
          subscribeClosed: () => () => {},
        },
      };

      const view = render(
        <LocalWebPreviewPanel serverId="srv-1" port={3000} path="/app" />,
      );
      await waitFor(() => {
        expect(view.getByTitle(expected.back)).toBeTruthy();
        expect(view.getByTitle(expected.forward)).toBeTruthy();
        expect(view.getByTitle(expected.bookmarks)).toBeTruthy();
      });
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it('renders localized OpenSpec tooltip, resize separator aria-label, and message input aria-label in SessionControls', async () => {
    for (const [locale, expected] of [
      [
        'en',
        {
          openspec: 'OpenSpec changes',
          resize: 'Resize message input from top edge',
          input: 'Message input',
        },
      ],
      [
        'zh-CN',
        {
          openspec: 'OpenSpec 变更',
          resize: '从顶部边缘调整消息输入框高度',
          input: '消息输入框',
        },
      ],
    ] as const) {
      await i18n.changeLanguage(locale);
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as never}
          activeSession={{
            name: 'deck_proj_brain',
            project: 'proj',
            role: 'brain',
            agentType: 'codex-sdk',
            state: 'idle',
            projectDir: '/tmp/proj',
          }}
          connected={true}
          quickData={{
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
          } as never}
          serverId="srv-1"
        />,
      );
      expect(screen.getByTitle(expected.openspec)).toBeTruthy();
      expect(screen.getByRole('separator', { name: expected.resize })).toBeTruthy();
      expect(screen.getByRole('textbox', { name: expected.input })).toBeTruthy();
      cleanup();
    }
  });

  it('reports localized session creation error via non-blocking callback without calling alert', async () => {
    const alertSpy = vi.spyOn(globalThis, 'alert').mockImplementation(() => {});
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onCreateError = vi.fn();
    let createFn: ReturnType<typeof useSubSessions>['create'] | null = null;

    function Harness({ ws }: { ws: ReturnType<typeof makeWs> }) {
      const { create } = useSubSessions('srv-1', ws as never, true, 'deck_proj_brain', false, onCreateError);
      createFn = create;
      return null;
    }

    const ws = makeWs();
    render(<Harness ws={ws} />);
    await waitFor(() => expect(createFn).not.toBeNull());

    for (const [locale, expectedError] of [
      ['en', 'Failed to create session: boom'],
      ['zh-CN', '创建会话失败：boom'],
    ] as const) {
      await i18n.changeLanguage(locale);
      apiMocks.createSubSession.mockRejectedValueOnce(new Error('boom'));
      await act(async () => {
        const res = await createFn?.('codex-sdk', undefined, '/tmp/proj');
        expect(res).toBeNull();
      });
      expect(onCreateError).toHaveBeenLastCalledWith(expectedError);
      expect(alertSpy).not.toHaveBeenCalled();
    }

    alertSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });
});
