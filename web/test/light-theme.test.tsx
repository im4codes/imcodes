/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  APP_THEME_DARK_META_COLOR,
  APP_THEME_DARK_PRO_META_COLOR,
  APP_THEME_LIGHT_META_COLOR,
  APP_THEME_MODE,
  APP_THEME_STORAGE_KEY,
  DEFAULT_APP_THEME_MODE,
  normalizeAppThemeMode,
  resolveAppTheme,
} from '@shared/theme.js';
import {
  applyAppTheme,
  initAppTheme,
  readAppThemeMode,
  SYSTEM_LIGHT_MEDIA_QUERY,
  useAppTheme,
  writeAppThemeMode,
} from '../src/theme.js';
import { DEFAULT_CHAT_FONT, FontPrefsDropdown } from '../src/components/FontPrefsDropdown.js';
import { SUPPORTED_LOCALES } from '../src/i18n/locales/index.js';
import { readStylesheetWithImports } from './helpers/read-css.js';

const apiSpies = vi.hoisted(() => ({
  getUserPref: vi.fn(async () => null as unknown),
  saveUserPref: vi.fn(async () => undefined),
}));

vi.mock('../src/api.js', () => ({
  getUserPref: apiSpies.getUserPref,
  saveUserPref: apiSpies.saveUserPref,
}));

const statusBarSpies = vi.hoisted(() => ({
  setStyle: vi.fn(),
  setBackgroundColor: vi.fn(),
}));

vi.mock('@capacitor/status-bar', () => ({
  StatusBar: statusBarSpies,
  Style: { Dark: 'DARK', Light: 'LIGHT' },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? _key,
  }),
}));

function installMatchMediaStub(initialMatches: boolean) {
  let matches = initialMatches;
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  const original = window.matchMedia;

  const stub = vi.fn((query: string) => ({
    get matches() {
      return query === SYSTEM_LIGHT_MEDIA_QUERY ? matches : false;
    },
    media: query,
    onchange: null,
    addEventListener: (_type: string, cb: (event: MediaQueryListEvent) => void) => {
      listeners.add(cb);
    },
    removeEventListener: (_type: string, cb: (event: MediaQueryListEvent) => void) => {
      listeners.delete(cb);
    },
    addListener: (cb: (event: MediaQueryListEvent) => void) => {
      listeners.add(cb);
    },
    removeListener: (cb: (event: MediaQueryListEvent) => void) => {
      listeners.delete(cb);
    },
    dispatchEvent: () => true,
  })) as unknown as typeof window.matchMedia;

  Object.defineProperty(window, 'matchMedia', { value: stub, configurable: true, writable: true });

  return {
    emitChange(nextMatches: boolean) {
      matches = nextMatches;
      const event = { matches: nextMatches, media: SYSTEM_LIGHT_MEDIA_QUERY } as MediaQueryListEvent;
      for (const listener of listeners) listener(event);
    },
    restore() {
      Object.defineProperty(window, 'matchMedia', { value: original, configurable: true, writable: true });
    },
  };
}

function collectStyleRuleSelectors(rawCss: string): string[] {
  const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');
  const selectors: string[] = [];

  function walkBlock(body: string) {
    let i = 0;
    while (i < body.length) {
      while (i < body.length && /\s/.test(body[i]!)) i += 1;
      if (i >= body.length) break;

      const braceIdx = body.indexOf('{', i);
      if (braceIdx === -1) break;
      const prelude = body.slice(i, braceIdx).trim();

      // Find balanced closing brace while respecting quoted strings
      let depth = 1;
      let j = braceIdx + 1;
      let quote: '"' | "'" | null = null;
      while (j < body.length && depth > 0) {
        const ch = body[j]!;
        if (quote) {
          if (ch === '\\') j += 1;
          else if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === '{') {
          depth += 1;
        } else if (ch === '}') {
          depth -= 1;
        }
        j += 1;
      }
      const inner = body.slice(braceIdx + 1, j - 1);
      i = j;

      if (!prelude) continue;
      if (prelude.startsWith('@keyframes') || prelude.startsWith('@-webkit-keyframes')) {
        continue;
      }
      if (prelude.startsWith('@media') || prelude.startsWith('@supports') || prelude.startsWith('@layer')) {
        walkBlock(inner);
        continue;
      }
      if (prelude.startsWith('@')) {
        continue;
      }

      // Split top-level comma-separated selectors (ignoring commas inside (...) attribute/pseudo args)
      let current = '';
      let parenDepth = 0;
      let bracketDepth = 0;
      let selQuote: '"' | "'" | null = null;
      for (let k = 0; k < prelude.length; k += 1) {
        const ch = prelude[k]!;
        if (selQuote) {
          current += ch;
          if (ch === selQuote) selQuote = null;
          continue;
        }
        if (ch === '"' || ch === "'") {
          selQuote = ch;
          current += ch;
        } else if (ch === '(') {
          parenDepth += 1;
          current += ch;
        } else if (ch === ')') {
          parenDepth = Math.max(0, parenDepth - 1);
          current += ch;
        } else if (ch === '[') {
          bracketDepth += 1;
          current += ch;
        } else if (ch === ']') {
          bracketDepth = Math.max(0, bracketDepth - 1);
          current += ch;
        } else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
          const trimmed = current.trim();
          if (trimmed) selectors.push(trimmed);
          current = '';
        } else {
          current += ch;
        }
      }
      const tail = current.trim();
      if (tail) selectors.push(tail);
    }
  }

  walkBlock(css);
  return selectors;
}

describe('global light theme infrastructure & isolation', () => {
  beforeEach(() => {
    localStorage.clear();
    delete document.documentElement.dataset.theme;
    document.documentElement.classList.remove('pro-unlocked');
    document.head.innerHTML = '<meta name="theme-color" content="#0a0e1a" />';
    statusBarSpies.setStyle.mockClear();
    statusBarSpies.setBackgroundColor.mockClear();
    apiSpies.getUserPref.mockReset();
    apiSpies.getUserPref.mockResolvedValue(null);
    apiSpies.saveUserPref.mockReset();
    apiSpies.saveUserPref.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    delete (globalThis as { Capacitor?: unknown }).Capacitor;
    vi.restoreAllMocks();
  });

  it('defaults to light mode and resolves light/dark/system cleanly via resolveAppTheme', () => {
    expect(DEFAULT_APP_THEME_MODE).toBe(APP_THEME_MODE.LIGHT);
    expect(normalizeAppThemeMode(undefined)).toBe('light');
    expect(normalizeAppThemeMode('bogus')).toBe('light');
    expect(resolveAppTheme(undefined, false)).toBe('light');
    expect(resolveAppTheme('system', false)).toBe('dark');
    expect(resolveAppTheme('system', true)).toBe('light');
    expect(resolveAppTheme('dark', true)).toBe('dark');
    expect(resolveAppTheme('light', false)).toBe('light');
    expect(resolveAppTheme('unknown', false)).toBe('light');
  });

  it('defaults new users to light mode, follows matchMedia when in system mode, and falls back safely without matchMedia', async () => {
    const mm = installMatchMediaStub(false);
    try {
      function Harness() {
        const { mode, resolved, setMode } = useAppTheme();
        return (
          <div>
            <span data-testid="mode">{mode}</span>
            <span data-testid="resolved">{resolved}</span>
            <button type="button" onClick={() => setMode('light')}>to-light</button>
            <button type="button" onClick={() => setMode('dark')}>to-dark</button>
            <button type="button" onClick={() => setMode('system')}>to-system</button>
          </div>
        );
      }

      render(<Harness />);
      expect(screen.getByTestId('mode').textContent).toBe('light');
      expect(screen.getByTestId('resolved').textContent).toBe('light');
      expect(document.documentElement.dataset.theme).toBe('light');
      expect(document.querySelector('meta[name="theme-color"]')?.getAttribute('content')).toBe(APP_THEME_LIGHT_META_COLOR);

      fireEvent.click(screen.getByText('to-dark'));
      expect(screen.getByTestId('mode').textContent).toBe('dark');
      expect(screen.getByTestId('resolved').textContent).toBe('dark');
      expect(localStorage.getItem(APP_THEME_STORAGE_KEY)).toBe('dark');
      expect(document.documentElement.dataset.theme).toBe('dark');
      expect(document.querySelector('meta[name="theme-color"]')?.getAttribute('content')).toBe(APP_THEME_DARK_META_COLOR);

      fireEvent.click(screen.getByText('to-system'));
      expect(screen.getByTestId('resolved').textContent).toBe('dark');

      act(() => {
        mm.emitChange(true);
      });
      expect(screen.getByTestId('resolved').textContent).toBe('light');
      expect(document.documentElement.dataset.theme).toBe('light');
      expect(document.querySelector('meta[name="theme-color"]')?.getAttribute('content')).toBe(APP_THEME_LIGHT_META_COLOR);

      act(() => {
        mm.emitChange(false);
      });
      expect(screen.getByTestId('resolved').textContent).toBe('dark');
    } finally {
      mm.restore();
    }

    // Without matchMedia, explicit system mode safely resolves to dark while light stays light
    const prevMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', { value: undefined, configurable: true, writable: true });
    try {
      expect(applyAppTheme('system')).toBe('dark');
      expect(document.documentElement.dataset.theme).toBe('dark');
      expect(applyAppTheme('light')).toBe('light');
      expect(document.documentElement.dataset.theme).toBe('light');
    } finally {
      Object.defineProperty(window, 'matchMedia', { value: prevMatchMedia, configurable: true, writable: true });
    }
  });

  it('syncs Capacitor StatusBar style/background on light/dark changes and preserves Pro dark meta color', async () => {
    (globalThis as { Capacitor?: { isNativePlatform: () => boolean } }).Capacitor = {
      isNativePlatform: () => true,
    };

    document.documentElement.classList.add('pro-unlocked');
    applyAppTheme('dark');
    expect(document.querySelector('meta[name="theme-color"]')?.getAttribute('content')).toBe(APP_THEME_DARK_PRO_META_COLOR);
    await waitFor(() => {
      expect(statusBarSpies.setStyle).toHaveBeenCalledWith({ style: 'DARK' });
      expect(statusBarSpies.setBackgroundColor).toHaveBeenCalledWith({ color: APP_THEME_DARK_PRO_META_COLOR });
    });

    applyAppTheme('light');
    expect(document.querySelector('meta[name="theme-color"]')?.getAttribute('content')).toBe(APP_THEME_LIGHT_META_COLOR);
    await waitFor(() => {
      expect(statusBarSpies.setStyle).toHaveBeenCalledWith({ style: 'LIGHT' });
      expect(statusBarSpies.setBackgroundColor).toHaveBeenCalledWith({ color: APP_THEME_LIGHT_META_COLOR });
    });
  });

  it('fails soft to light (even on dark OS) if localStorage throws SecurityError at runtime', () => {
    const mm = installMatchMediaStub(false);
    const getSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });
    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });

    try {
      expect(readAppThemeMode()).toBe('light');
      expect(initAppTheme()).toBe('light');
      expect(document.documentElement.dataset.theme).toBe('light');

      function Harness() {
        const { mode, resolved } = useAppTheme();
        return <span data-testid="err-state">{`${mode}:${resolved}`}</span>;
      }
      render(<Harness />);
      expect(screen.getByTestId('err-state').textContent).toBe('light:light');

      act(() => {
        mm.emitChange(false);
      });
      expect(document.documentElement.dataset.theme).toBe('light');

      expect(() => writeAppThemeMode('dark')).not.toThrow();
      expect(document.documentElement.dataset.theme).toBe('dark');
    } finally {
      getSpy.mockRestore();
      setSpy.mockRestore();
      mm.restore();
    }
  });

  it('keeps theme local, supports same-device storage/media/PC-bridge sync, and ignores remote app_theme preferences', async () => {
    const mm = installMatchMediaStub(false);
    const pcSyncTheme = vi.fn();
    (globalThis as {
      __IMCODES_PC_APP__?: { theme?: { syncTheme?: (mode: string, resolved: string) => void } };
    }).__IMCODES_PC_APP__ = { theme: { syncTheme: pcSyncTheme } };
    apiSpies.getUserPref.mockResolvedValue(JSON.stringify({ v: 'dark', t: 9000 }));
    window.localStorage.setItem(APP_THEME_STORAGE_KEY, 'light');

    try {
      function SyncHarness() {
        const { mode, resolved } = useAppTheme();
        return (
          <div>
            <span data-testid="sync-mode">{`${mode}:${resolved}`}</span>
            <FontPrefsDropdown prefs={DEFAULT_CHAT_FONT} onChange={vi.fn()} />
          </div>
        );
      }

      render(<SyncHarness />);

      await waitFor(() => {
        expect(screen.getByTestId('sync-mode').textContent).toBe('light:light');
      });
      expect(document.documentElement.dataset.theme).toBe('light');
      expect(pcSyncTheme).toHaveBeenLastCalledWith('light', 'light');
      expect(apiSpies.getUserPref).not.toHaveBeenCalled();
      expect(apiSpies.saveUserPref).not.toHaveBeenCalled();

      // Window focus must not pull or overwrite local theme from remote preferences.
      act(() => {
        window.dispatchEvent(new Event('focus'));
      });
      expect(screen.getByTestId('sync-mode').textContent).toBe('light:light');
      expect(document.documentElement.dataset.theme).toBe('light');
      expect(apiSpies.getUserPref).not.toHaveBeenCalled();
      expect(apiSpies.saveUserPref).not.toHaveBeenCalled();

      // Explicit local selections (dark / light / system) persist only locally.
      fireEvent.click(screen.getByRole('button', { name: 'Aa' }));
      fireEvent.click(screen.getByTestId('theme-mode-dark'));
      expect(window.localStorage.getItem(APP_THEME_STORAGE_KEY)).toBe('dark');
      expect(screen.getByTestId('sync-mode').textContent).toBe('dark:dark');
      expect(pcSyncTheme).toHaveBeenLastCalledWith('dark', 'dark');

      fireEvent.click(screen.getByTestId('theme-mode-system'));
      expect(window.localStorage.getItem(APP_THEME_STORAGE_KEY)).toBe('system');
      expect(screen.getByTestId('sync-mode').textContent).toBe('system:dark');
      act(() => {
        mm.emitChange(true);
      });
      expect(screen.getByTestId('sync-mode').textContent).toBe('system:light');
      expect(pcSyncTheme).toHaveBeenLastCalledWith('system', 'light');

      // Same-device cross-tab storage event updates theme locally without remote pref calls.
      act(() => {
        window.localStorage.setItem(APP_THEME_STORAGE_KEY, 'dark');
        window.dispatchEvent(
          new StorageEvent('storage', { key: APP_THEME_STORAGE_KEY, newValue: 'dark' }),
        );
      });
      expect(screen.getByTestId('sync-mode').textContent).toBe('dark:dark');
      expect(document.documentElement.dataset.theme).toBe('dark');

      fireEvent.click(screen.getByTestId('theme-mode-light'));
      expect(window.localStorage.getItem(APP_THEME_STORAGE_KEY)).toBe('light');
      expect(screen.getByTestId('sync-mode').textContent).toBe('light:light');
      expect(apiSpies.getUserPref).not.toHaveBeenCalled();
      expect(apiSpies.saveUserPref).not.toHaveBeenCalled();
    } finally {
      delete (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
      mm.restore();
    }
  });

  it('restores light theme by default in index.html pre-paint script and preserves stored dark/system/pro choices', () => {
    const indexHtml = readFileSync(resolve(__dirname, '../index.html'), 'utf8');
    const headScript = indexHtml.match(/<script>\s*([\s\S]*?)<\/script>\s*<\/head>/)?.[1] ?? '';
    expect(headScript).toContain(APP_THEME_STORAGE_KEY);

    const runHead = (opts: { storedTheme?: string | null; proUnlocked?: string | null; prefersLight?: boolean; throwStorage?: boolean }) => {
      const dataset: Record<string, string> = {};
      const classes = new Set<string>();
      const meta: Record<string, string> = { content: '#f8fafc' };
      const fakeDoc = {
        documentElement: {
          dataset,
          classList: { add: (c: string) => classes.add(c), contains: (c: string) => classes.has(c) },
        },
        querySelector: (sel: string) => (sel === 'meta[name="theme-color"]' ? { setAttribute: (k: string, v: string) => { meta[k] = v; } } : null),
      };
      const fakeWin: Record<string, unknown> = {
        matchMedia: opts.prefersLight === undefined ? undefined : () => ({ matches: opts.prefersLight }),
      };
      if (opts.throwStorage) {
        Object.defineProperty(fakeWin, 'localStorage', {
          get() {
            throw new DOMException('blocked', 'SecurityError');
          },
        });
      } else {
        fakeWin.localStorage = {
          getItem: (k: string) => (k === APP_THEME_STORAGE_KEY ? (opts.storedTheme ?? null) : (k === 'imcodes_pro_theme_unlocked' ? (opts.proUnlocked ?? null) : null)),
        };
      }
      new Function('window', 'document', headScript)(fakeWin, fakeDoc);
      return { theme: dataset.theme, metaColor: meta.content, pro: classes.has('pro-unlocked') };
    };

    expect(runHead({ prefersLight: false })).toEqual({ theme: 'light', metaColor: '#f8fafc', pro: false });
    expect(runHead({ prefersLight: true })).toEqual({ theme: 'light', metaColor: '#f8fafc', pro: false });
    expect(runHead({ storedTheme: 'system', prefersLight: false })).toEqual({ theme: 'dark', metaColor: '#0a0e1a', pro: false });
    expect(runHead({ storedTheme: 'system', prefersLight: true })).toEqual({ theme: 'light', metaColor: '#f8fafc', pro: false });
    expect(runHead({ storedTheme: 'dark', prefersLight: true, proUnlocked: '1' })).toEqual({ theme: 'dark', metaColor: '#080b10', pro: true });
    expect(runHead({ storedTheme: 'light', prefersLight: false, proUnlocked: '1' })).toEqual({ theme: 'light', metaColor: '#f8fafc', pro: true });
    expect(runHead({ throwStorage: true, prefersLight: false })).toEqual({ theme: 'light', metaColor: '#f8fafc', pro: false });
  });

  it('strictly scopes EVERY rule in styles-light.css under html[data-theme="light"] with zero backdrop-filter blur, readable FileBrowser markdown preview children, and dark Remote Desktop stage preserved', () => {
    const lightCss = readStylesheetWithImports(resolve(__dirname, '../src/styles-light.css'));
    const mainTsx = readFileSync(resolve(__dirname, '../src/main.tsx'), 'utf8');

    expect(mainTsx.indexOf("import './styles.css';")).toBeGreaterThan(-1);
    expect(mainTsx.indexOf("import './styles-light.css';")).toBeGreaterThan(mainTsx.indexOf("import './styles.css';"));
    expect(mainTsx).toContain('initAppTheme()');
    expect(lightCss).not.toMatch(/backdrop-filter:\s*blur\(/i);

    const selectors = collectStyleRuleSelectors(lightCss);
    expect(selectors.length).toBeGreaterThan(60);
    for (const sel of selectors) {
      expect(sel.startsWith('html[data-theme="light"]'), `Unscoped selector in styles-light.css: ${sel}`).toBe(true);
    }

    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.fb-preview-md\s+h1/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.fb-preview-md\s+th/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.fb-preview-md\s+a\s*\{/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.fb-preview-md\s+code\s*\{/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.fb-preview-md\s+pre\s*\{/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.fb-preview-md\s+blockquote\s*\{/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.fb-preview-code\s*\{/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.hljs\s*\{/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.remote-desktop-stage/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.remote-desktop-toolbar-shell/);
  });

  it('renders System / Dark / Light switcher in FontPrefsDropdown and provides translations in all 7 locales', () => {
    const mm = installMatchMediaStub(false);
    try {
      render(<FontPrefsDropdown prefs={DEFAULT_CHAT_FONT} onChange={vi.fn()} />);
      fireEvent.click(screen.getByRole('button', { name: 'Aa' }));

      const systemBtn = screen.getByTestId('theme-mode-system');
      const darkBtn = screen.getByTestId('theme-mode-dark');
      const lightBtn = screen.getByTestId('theme-mode-light');

      expect(systemBtn.compareDocumentPosition(darkBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(darkBtn.compareDocumentPosition(lightBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(lightBtn.getAttribute('aria-pressed')).toBe('true');

      fireEvent.click(darkBtn);
      expect(darkBtn.getAttribute('aria-pressed')).toBe('true');
      expect(document.documentElement.dataset.theme).toBe('dark');
      expect(localStorage.getItem(APP_THEME_STORAGE_KEY)).toBe('dark');

      fireEvent.click(lightBtn);
      expect(lightBtn.getAttribute('aria-pressed')).toBe('true');
      expect(document.documentElement.dataset.theme).toBe('light');
      expect(localStorage.getItem(APP_THEME_STORAGE_KEY)).toBe('light');
    } finally {
      mm.restore();
    }

    for (const locale of SUPPORTED_LOCALES) {
      const json = JSON.parse(readFileSync(resolve(__dirname, `../src/i18n/locales/${locale}.json`), 'utf8')) as {
        chat?: { font?: Record<string, unknown>; theme_switch_to_dark?: unknown; theme_switch_to_light?: unknown };
        settings?: Record<string, unknown>;
      };
      expect(typeof json.chat?.font?.themeLabel).toBe('string');
      expect((json.chat?.font?.themeLabel as string).length).toBeGreaterThan(0);
      expect(typeof json.chat?.font?.themeSystem).toBe('string');
      expect(typeof json.chat?.font?.themeDark).toBe('string');
      expect(typeof json.chat?.font?.themeLight).toBe('string');
      expect(typeof json.chat?.theme_switch_to_dark).toBe('string');
      expect((json.chat?.theme_switch_to_dark as string).length).toBeGreaterThan(0);
      expect(typeof json.chat?.theme_switch_to_light).toBe('string');
      expect((json.chat?.theme_switch_to_light as string).length).toBeGreaterThan(0);
      expect(typeof json.settings?.theme_desc).toBe('string');
      expect((json.settings?.theme_desc as string).length).toBeGreaterThan(0);
    }
  });
});
