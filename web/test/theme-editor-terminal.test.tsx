/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { h } from 'preact';
import { render, act, cleanup } from '@testing-library/preact';

const {
  xtermInstances,
  cmViews,
  compartmentReconfigureCalls,
} = vi.hoisted(() => ({
  xtermInstances: [] as Array<{
    open: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
    reset: ReturnType<typeof vi.fn>;
    loadAddon: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
    options: { theme?: Record<string, string> };
    attachCustomKeyEventHandler: ReturnType<typeof vi.fn>;
    hasSelection: ReturnType<typeof vi.fn>;
    getSelection: ReturnType<typeof vi.fn>;
    onData: ReturnType<typeof vi.fn>;
    onResize: ReturnType<typeof vi.fn>;
    onScroll: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
    scrollToBottom: ReturnType<typeof vi.fn>;
    buffer: { active: { baseY: number; viewportY: number } };
    cols: number;
    rows: number;
    scrollHistory: string[];
  }>,
  cmViews: [] as Array<{
    docText: string;
    destroyed: boolean;
    dispatch: ReturnType<typeof vi.fn>;
    state: {
      doc: { toString: () => string; length: number };
      replaceSelection: ReturnType<typeof vi.fn>;
    };
  }>,
  compartmentReconfigureCalls: [] as Array<unknown>,
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

vi.mock('xterm', () => ({
  Terminal: vi.fn().mockImplementation((opts?: { theme?: Record<string, string> }) => {
    const scrollHistory: string[] = [];
    const inst = {
      open: vi.fn(),
      write: vi.fn((chunk: string | Uint8Array) => {
        scrollHistory.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk));
      }),
      reset: vi.fn(() => { scrollHistory.length = 0; }),
      loadAddon: vi.fn(),
      dispose: vi.fn(),
      options: { theme: opts?.theme },
      attachCustomKeyEventHandler: vi.fn(),
      hasSelection: vi.fn().mockReturnValue(false),
      getSelection: vi.fn().mockReturnValue(''),
      onData: vi.fn(),
      onResize: vi.fn(),
      onScroll: vi.fn(),
      focus: vi.fn(),
      scrollToBottom: vi.fn(),
      buffer: { active: { baseY: 12, viewportY: 12 } },
      cols: 80,
      rows: 24,
      scrollHistory,
    };
    xtermInstances.push(inst);
    return inst;
  }),
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: vi.fn().mockImplementation(() => ({ fit: vi.fn() })),
}));

vi.mock('@xterm/addon-web-links', () => ({
  WebLinksAddon: vi.fn().mockImplementation(() => ({})),
}));

vi.mock('codemirror', () => {
  const updateCallbacks: Array<(u: { docChanged: boolean; state: { doc: { toString: () => string; length: number } } }) => void> = [];
  class MockEditorView {
    docText = '';
    destroyed = false;
    state = {
      doc: { toString: () => this.docText, length: 0 },
      replaceSelection: vi.fn((text: string) => ({ changes: { from: 0, to: 0, insert: text } })),
    };
    dispatch = vi.fn((spec?: { changes?: { insert?: string }; effects?: unknown }) => {
      if (spec?.changes && typeof spec.changes.insert === 'string') {
        this.docText = spec.changes.insert;
        this.state.doc.length = this.docText.length;
        for (const cb of updateCallbacks) {
          cb({ docChanged: true, state: this.state });
        }
      }
      if (spec?.effects !== undefined) {
        compartmentReconfigureCalls.push(spec.effects);
      }
    });
    destroy = vi.fn(() => { this.destroyed = true; });
    focus = vi.fn();
    constructor(config?: { state?: { doc?: { toString: () => string } } }) {
      if (typeof config?.state?.doc?.toString === 'function') {
        this.docText = config.state.doc.toString();
        this.state.doc.length = this.docText.length;
      }
      cmViews.push(this);
    }
    static theme() { return { kind: 'cm-theme' }; }
    static domEventHandlers() { return { kind: 'dom-handlers' }; }
    static updateListener = {
      of: (cb: (u: { docChanged: boolean; state: { doc: { toString: () => string; length: number } } }) => void) => {
        updateCallbacks.push(cb);
        return { kind: 'update-listener' };
      },
    };
  }
  return { EditorView: MockEditorView, basicSetup: [] };
});

vi.mock('@codemirror/state', () => ({
  EditorState: {
    create: (cfg?: { doc?: string; extensions?: unknown[] }) => ({
      doc: { toString: () => cfg?.doc ?? '', length: (cfg?.doc ?? '').length },
      extensions: cfg?.extensions ?? [],
    }),
  },
  Compartment: class MockCompartment {
    of(ext: unknown) {
      return { kind: 'compartment-of', ext };
    }
    reconfigure(ext: unknown) {
      return { kind: 'compartment-reconfigure', ext };
    }
  },
}));

vi.mock('@codemirror/theme-one-dark', () => ({ oneDark: { kind: 'one-dark' } }));
vi.mock('@codemirror/language', () => ({
  HighlightStyle: { define: vi.fn(() => ({ kind: 'highlight-style' })) },
  syntaxHighlighting: vi.fn((style: unknown) => ({ kind: 'syntax-highlighting', style })),
}));
vi.mock('@codemirror/lang-javascript', () => ({ javascript: () => [] }));
vi.mock('@codemirror/lang-python', () => ({ python: () => [] }));
vi.mock('@codemirror/lang-json', () => ({ json: () => [] }));
vi.mock('@codemirror/lang-html', () => ({ html: () => [] }));
vi.mock('@codemirror/lang-css', () => ({ css: () => [] }));
vi.mock('@codemirror/lang-markdown', () => ({ markdown: () => [] }));
vi.mock('@codemirror/lang-java', () => ({ java: () => [] }));
vi.mock('@codemirror/lang-cpp', () => ({ cpp: () => [] }));
vi.mock('@codemirror/lang-rust', () => ({ rust: () => [] }));
vi.mock('@codemirror/lang-go', () => ({ go: () => [] }));
vi.mock('@codemirror/lang-sql', () => ({ sql: () => [] }));
vi.mock('@codemirror/lang-php', () => ({ php: () => [] }));
vi.mock('@codemirror/lang-xml', () => ({ xml: () => [] }));
vi.mock('@codemirror/lang-yaml', () => ({ yaml: () => [] }));
vi.mock('@codemirror/lang-sass', () => ({ sass: () => [] }));
vi.mock('@codemirror/lang-less', () => ({ less: () => [] }));
vi.mock('@codemirror/lang-wast', () => ({ wast: () => [] }));

import { FileEditorContent } from '../src/components/FileEditor.js';
import { TerminalView, type TerminalTransport } from '../src/components/TerminalView.js';
import {
  DARK_TERMINAL_THEME,
  LIGHT_TERMINAL_THEME,
  writeAppThemeMode,
  resolveTerminalTheme,
} from '../src/theme.js';

global.ResizeObserver = vi.fn().mockImplementation(() => ({
  observe: vi.fn(),
  unobserve: vi.fn(),
  disconnect: vi.fn(),
}));

describe('Theme reactivity for FileEditor and TerminalView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    xtermInstances.length = 0;
    cmViews.length = 0;
    compartmentReconfigureCalls.length = 0;
    localStorage.clear();
    writeAppThemeMode('dark');
  });

  afterEach(() => {
    cleanup();
    writeAppThemeMode('dark');
  });

  it('reconfigures FileEditor CodeMirror Compartment theme in place without remounting or losing unsaved edits', () => {
    const onDirtyChange = vi.fn();
    const onContentChange = vi.fn();
    const fakeWs = { send: vi.fn(), onMessage: vi.fn(() => () => {}) } as any;

    render(
      <FileEditorContent
        ws={fakeWs}
        path="src/demo.ts"
        content="const a = 1;"
        mtime={1000}
        onMessage={() => () => {}}
        onDirtyChange={onDirtyChange}
        onContentChange={onContentChange}
      />,
    );

    expect(cmViews).toHaveLength(1);
    const view = cmViews[0];
    expect(view.docText).toBe('const a = 1;');

    // Simulate user editing unsaved buffer
    act(() => {
      view.dispatch({ changes: { insert: 'const a = 42; // unsaved' } });
    });
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    expect(onContentChange).toHaveBeenLastCalledWith('const a = 42; // unsaved');

    const baselineReconfigCount = compartmentReconfigureCalls.length;

    // Switch dark -> light -> dark
    act(() => {
      writeAppThemeMode('light');
    });
    expect(cmViews).toHaveLength(1);
    expect(view.destroyed).toBe(false);
    expect(view.docText).toBe('const a = 42; // unsaved');
    expect(compartmentReconfigureCalls.length).toBeGreaterThan(baselineReconfigCount);
    const lightEffect = compartmentReconfigureCalls[compartmentReconfigureCalls.length - 1] as {
      kind: string;
      ext: unknown[];
    };
    expect(lightEffect.kind).toBe('compartment-reconfigure');
    expect(Array.isArray(lightEffect.ext)).toBe(true);

    act(() => {
      writeAppThemeMode('dark');
    });
    expect(cmViews).toHaveLength(1);
    expect(view.destroyed).toBe(false);
    expect(view.docText).toBe('const a = 42; // unsaved');
    const darkEffect = compartmentReconfigureCalls[compartmentReconfigureCalls.length - 1] as {
      kind: string;
      ext: { kind?: string };
    };
    expect(darkEffect.kind).toBe('compartment-reconfigure');
    expect(darkEffect.ext).toEqual({ kind: 'one-dark' });
  });

  it('switches TerminalView xterm options.theme live without reconnecting transport or clearing scrollback', () => {
    expect(resolveTerminalTheme('dark')).toEqual(DARK_TERMINAL_THEME);
    expect(resolveTerminalTheme('light')).toEqual(LIGHT_TERMINAL_THEME);
    expect(LIGHT_TERMINAL_THEME.background).toBe('#ffffff');
    expect(LIGHT_TERMINAL_THEME.foreground).toBe('#0f172a');

    let rawHandler: ((data: Uint8Array) => void) | null = null;
    const onRawOutputUnsub = vi.fn();
    const transport: TerminalTransport = {
      sendInput: vi.fn(),
      sendResize: vi.fn(),
      onRawOutput: vi.fn((cb) => {
        rawHandler = cb;
        return onRawOutputUnsub;
      }),
    };

    render(
      <TerminalView
        sessionName="deck_app_brain"
        ws={null}
        connected={true}
        transport={transport}
        active={true}
      />,
    );

    expect(xtermInstances).toHaveLength(1);
    const term = xtermInstances[0];
    expect(term.options.theme).toEqual(DARK_TERMINAL_THEME);

    // Stream terminal output into scrollback
    act(() => {
      rawHandler?.(new TextEncoder().encode('build ok\r\n'));
    });

    // Switch to light mode
    act(() => {
      writeAppThemeMode('light');
    });
    expect(xtermInstances).toHaveLength(1);
    expect(term.options.theme).toEqual(LIGHT_TERMINAL_THEME);
    expect(term.reset).not.toHaveBeenCalled();
    expect(term.dispose).not.toHaveBeenCalled();
    expect(onRawOutputUnsub).not.toHaveBeenCalled();
    expect(transport.onRawOutput).toHaveBeenCalledTimes(1);

    // Switch back to dark mode
    act(() => {
      writeAppThemeMode('dark');
    });
    expect(xtermInstances).toHaveLength(1);
    expect(term.options.theme).toEqual(DARK_TERMINAL_THEME);
    expect(term.reset).not.toHaveBeenCalled();
    expect(term.dispose).not.toHaveBeenCalled();
  });
});
