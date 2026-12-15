import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { LOCAL_PANEL_WINDOW_TITLE } from '../../shared/local-panel-window.js';
import { localPanelStringsEmbedSource, LOCAL_PANEL_STRINGS, UI_LOCALE_AUTONYMS, localPanelText } from '../../shared/local-panel-strings.js';
import {
  UI_LOCALES, isUiLocale, matchUiLocale, resolveUiLocale, systemLanguagesOf, uiLocaleEmbedSource, uiLocaleFromPreference,
} from '../../shared/ui-locale.js';
import { LOCAL_PANEL_PAGE_CSS } from '../../src/node/local-panel-page-style.js';
import { LOCAL_PANEL_PAGE_SCRIPT } from '../../src/node/local-panel-page-script.js';
import { renderLocalPanelPage } from '../../src/node/local-panel-page.js';

const page = renderLocalPanelPage({ publicNodeId: '1234567890', manageUrl: 'https://example.test/?m=1', shareUrl: 'https://example.test/?s=1', csrf: 'token' });

describe('the panel page is one self-contained document', () => {
  it('has the constant window title and loads nothing from anywhere', () => {
    expect(page).toContain(`<title>${LOCAL_PANEL_WINDOW_TITLE}</title>`);
    // No external script, stylesheet, font, image or frame; the only link is the inline icon.
    expect(page).not.toMatch(/<script[^>]*\ssrc=/iu);
    expect(page).not.toMatch(/<link[^>]*rel=["']?(?:stylesheet|preload|prefetch|modulepreload)/iu);
    expect(page).not.toMatch(/<(?:iframe|img|video|audio|embed|object|source)\b/iu);
    expect(page).not.toMatch(/@import/iu);
    expect(LOCAL_PANEL_PAGE_CSS).not.toMatch(/url\((?!["']?data:)/iu);
    const links = [...page.matchAll(/<link\b[^>]*>/giu)].map((match) => match[0]);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatch(/rel="icon" href="data:image\/svg\+xml,/u);
    // Every absolute URL in the document is either the SVG namespace or the node-built management URLs in the bootstrap data.
    const urls = [...page.matchAll(/https?:\/\/[^\s"'<>)\\]+/giu)].map((match) => match[0]).filter((url) => !url.startsWith('http://www.w3.org/'));
    expect(urls.sort()).toEqual(['https://example.test/?m=1', 'https://example.test/?s=1']);
    expect(page).not.toMatch(/<a\b[^>]*\shref=/iu);
  });

  it('puts the bootstrap data in as JSON that cannot close the script element', () => {
    const hostile = renderLocalPanelPage({ publicNodeId: '1</script><script>alert(1)', manageUrl: 'https://x/', shareUrl: 'https://x/', csrf: 'c' });
    expect(hostile).not.toContain('1</script><script>alert(1)');
    expect(hostile.match(/<script>/gu)).toHaveLength(1);
  });

  it('keeps the page shell free of features WKWebView 15 (macOS 12) does not have', () => {
    const forbiddenCss = [':has(', '@container', 'subgrid', 'color-mix(', '@layer', 'dvh', 'svh', 'lvh', 'aspect-ratio', 'inset:', 'accent-color', '@scope', '&:', 'text-wrap'];
    for (const token of forbiddenCss) expect(LOCAL_PANEL_PAGE_CSS, token).not.toContain(token);
    expect(page).not.toMatch(/<dialog\b/iu);
    // No CSS nesting: a style rule may only open inside an @media / @supports block, never inside another style rule.
    const stack: boolean[] = [];
    let prelude = '';
    for (const ch of LOCAL_PANEL_PAGE_CSS) {
      if (ch === '{') {
        const isAt = prelude.trim().startsWith('@');
        if (!isAt && stack.includes(false)) throw new Error(`nested style rule near: ${prelude.trim()}`);
        stack.push(isAt);
        prelude = '';
      } else if (ch === '}') { stack.pop(); prelude = ''; } else if (ch === ';') prelude = '';
      else prelude += ch;
    }
    // The focus ring keeps a fallback for engines without :focus-visible.
    expect(LOCAL_PANEL_PAGE_CSS).toContain(':focus{outline');
    expect(LOCAL_PANEL_PAGE_CSS).toContain(':focus:not(:focus-visible){outline:none}');
  });

  it('keeps the script to syntax and APIs of Safari 15 / WebView2 (no newer operators, methods or top-level await)', () => {
    const script = `${uiLocaleEmbedSource()}\n${localPanelStringsEmbedSource()}\n${LOCAL_PANEL_PAGE_SCRIPT}`;
    const forbidden: Array<[string, RegExp]> = [
      ['logical assignment', /(?:\|\||&&|\?\?)=/u],
      ['private fields', /#[A-Za-z_]\w*\s*[=;(]/u],
      ['static blocks', /static\s*\{/u],
      ['Array.prototype.at', /\.at\(/u],
      ['String.replaceAll', /\.replaceAll\(/u],
      ['Object.hasOwn', /Object\.hasOwn\(/u],
      ['structuredClone', /structuredClone\(/u],
      ['regex lookbehind', /\(\?<[=!]/u],
      ['dynamic import', /\bimport\s*\(/u],
      ['top-level await', /^\s*await\s/mu],
      ['findLast', /\.findLast(?:Index)?\(/u],
      ['Array.prototype.group', /\.group(?:ToMap)?\(/u],
      ['template literal in page script', /`/u],
    ];
    for (const [label, pattern] of forbidden) expect(script, label).not.toMatch(pattern);
    // It must also simply parse and run as a classic script.
    expect(() => new Function(script)).not.toThrow();
  });

  it('answers no fetch to any host but its own origin (only relative paths and window.open of the node-built URLs)', () => {
    expect(LOCAL_PANEL_PAGE_SCRIPT).not.toMatch(/fetch\(\s*['"]https?:/u);
    expect(LOCAL_PANEL_PAGE_SCRIPT).not.toMatch(/XMLHttpRequest|WebSocket|EventSource|sendBeacon|importScripts/u);
    expect(LOCAL_PANEL_PAGE_SCRIPT).not.toMatch(/location\s*(?:\.href)?\s*=/u);
  });
});

describe('the embedded shared code is the shared code', () => {
  const evaluate = (source: string, expression: string): unknown => runInNewContext(`${source}\n(${expression})`, {}, { timeout: 2_000 });

  it('the system-language resolver, evaluated alone in an empty sandbox, answers exactly like the module', () => {
    const source = uiLocaleEmbedSource();
    const inputs: unknown[] = [
      [], ['en'], ['de', 'ja-JP'], ['zh-Hant'], ['zh-Hant-TW', 'en'], ['zh-HK'], ['zh-MO'], ['zh-SG'], ['zh'], ['zh-Hans-TW'], ['zh-Hant-CN'],
      ['es-419'], ['ru-RU'], ['ko_KR'], ['und'], [''], [null, 4], undefined, null, 'fr', 'ko', ['pt-BR', 'de', 'it', 'ru'],
    ];
    for (const input of inputs) {
      expect(evaluate(source, `resolveUiLocale(${JSON.stringify(input)})`), JSON.stringify(input)).toBe(resolveUiLocale(input as never));
    }
    for (const tag of ['en', 'zh-TW', 'ja', 'xx', 'zh-Hans', '', 7, null]) {
      expect(evaluate(source, `matchUiLocale(${JSON.stringify(tag)})`), String(tag)).toBe(matchUiLocale(tag));
      expect(evaluate(source, `isUiLocale(${JSON.stringify(tag)})`), String(tag)).toBe(isUiLocale(tag));
    }
    for (const preference of ['system', 'ru', 'klingon', null, undefined]) {
      expect(evaluate(source, `uiLocaleFromPreference(${JSON.stringify(preference ?? null)}, ["ko-KR"])`)).toBe(uiLocaleFromPreference(preference ?? null, ['ko-KR']));
    }
    expect(evaluate(source, 'systemLanguagesOf({languages:["a","b"],language:"a"}).join()')).toBe(systemLanguagesOf({ languages: ['a', 'b'], language: 'a' }).join());
    expect(evaluate(source, 'UI_LOCALES.join()')).toBe(UI_LOCALES.join());
    // No hidden dependency on the module: the source refers to nothing outside itself and carries no compiler helper.
    expect(source).not.toMatch(/__name|__publicField|__defProp|require\(|import /u);
  });

  it('the strings table and lookup, evaluated alone, answer exactly like the module for every locale and key', () => {
    const source = localPanelStringsEmbedSource();
    expect(source).not.toMatch(/__name|__publicField|__defProp|require\(|import /u);
    for (const locale of UI_LOCALES) {
      for (const key of Object.keys(LOCAL_PANEL_STRINGS.en)) {
        expect(evaluate(source, `localPanelText(${JSON.stringify(locale)}, ${JSON.stringify(key)}, {n: 3})`), `${locale}.${key}`)
          .toBe(localPanelText(locale, key as never, { n: 3 }));
      }
    }
    expect(evaluate(source, 'UI_LOCALE_AUTONYMS["zh-TW"]')).toBe(UI_LOCALE_AUTONYMS['zh-TW']);
    expect(evaluate(source, 'localPanelText("xx","share")')).toBe('Share');
  });
});

describe('the server-connection banner', () => {
  it('is part of the page, hidden until the node reports an unreachable server, and filled with textContent only', () => {
    expect(page).toContain('id="serverBanner"');
    expect(page).toMatch(/id="serverBanner"[^>]*\shidden>/u);
    expect(LOCAL_PANEL_PAGE_SCRIPT).toContain("$('serverText').textContent = T('serverText'");
    expect(LOCAL_PANEL_PAGE_SCRIPT).not.toMatch(/serverText'\)\.innerHTML/u);
  });

  it('every language has a title, a sentence with {{host}} and {{reason}}, and every reason', () => {
    for (const locale of UI_LOCALES) {
      const text = LOCAL_PANEL_STRINGS[locale].serverText;
      expect(text, locale).toContain('{{host}}');
      expect(text, locale).toContain('{{reason}}');
      expect(localPanelText(locale, 'serverText', { host: 'im.example:443', reason: localPanelText(locale, 'reasonTimeout') }), locale)
        .not.toContain('{{');
      for (const key of ['serverTitle', 'reasonTimeout', 'reasonRefused', 'reasonDns', 'reasonTls', 'reasonReset', 'reasonRejected', 'reasonOther'] as const) {
        expect(LOCAL_PANEL_STRINGS[locale][key].length, `${locale}.${key}`).toBeGreaterThan(2);
      }
    }
  });
});

describe('the Coding Daemon card and modals', () => {
  it('starts hidden and populates daemon metadata, errors, and logs strictly via textContent', () => {
    expect(page).toContain('id="daemonCard"');
    expect(page).toMatch(/id="daemonCard"[^>]*\shidden\b/u);
    expect(page).toContain('id="daemonBindModal"');
    expect(page).toMatch(/id="daemonBindModal"[^>]*\shidden>/u);
    expect(page).toContain('id="daemonLogsModal"');
    expect(page).toMatch(/id="daemonLogsModal"[^>]*\shidden>/u);
    expect(LOCAL_PANEL_PAGE_SCRIPT).toContain("$('daemonMeta').textContent");
    expect(LOCAL_PANEL_PAGE_SCRIPT).toContain('pre.textContent = data && data.text');
    expect(LOCAL_PANEL_PAGE_SCRIPT).not.toMatch(/daemon(?:Meta|Hint|LogsPre|LogsMeta)'?\)\.innerHTML/u);
  });
});

describe('the Phase 2B unbound setup wizard markup and strings', () => {
  it('includes setup view hidden by default and complete non-empty 7-locale setup strings without literal URLs', () => {
    expect(page).toContain('id="viewSetup"');
    expect(page).toContain('id="setupBrowserBtn"');
    expect(page).toContain('id="setupManualForm"');
    expect(LOCAL_PANEL_PAGE_SCRIPT).toContain('renderSetup');
    for (const locale of UI_LOCALES) {
      for (const key of [
        'setupTitle', 'setupSubtitle', 'setupRelayLabel', 'setupRelayPlaceholder',
        'setupSignInBrowser', 'setupAwaitingBrowser', 'setupCancelBrowser',
        'setupManualToggle', 'setupBindSubmit', 'setupBindFailed', 'setupComplete',
      ] as const) {
        expect(LOCAL_PANEL_STRINGS[locale][key].length, `${locale}.${key}`).toBeGreaterThan(1);
        expect(LOCAL_PANEL_STRINGS[locale][key], `${locale}.${key} no literal http`).not.toMatch(/https?:\/\//i);
      }
    }
  });

  it('includes local password controls and consent authorization modal across all 7 locales', () => {
    expect(page).toContain('id="localPwCard"');
    expect(page).toContain('id="localPwPolicy"');
    expect(page).toContain('id="localPwInput"');
    expect(page).toContain('minlength="8" maxlength="32"');
    expect(page).toContain('id="localPwGenBtn"');
    expect(page).toContain('id="localPwCopyBtn"');
    expect(page).toContain('id="consentModal"');
    expect(page).toContain('id="consentAllowBtn"');
    expect(page).toContain('id="consentDenyBtn"');
    expect(page).toContain('.local-pw-input-row{display:flex;flex-wrap:wrap;');
    expect(page).toContain('.local-pw-head .pill{max-width:100%;min-width:0;');
    expect(page).toContain('@media (max-width:780px)');
    expect(LOCAL_PANEL_PAGE_SCRIPT).toContain('renderLocalPassword');
    expect(LOCAL_PANEL_PAGE_SCRIPT).toContain('renderConsentModal');
    expect(LOCAL_PANEL_PAGE_SCRIPT).not.toMatch(/consentRequester'\)\.innerHTML/u);
    for (const locale of UI_LOCALES) {
      for (const key of [
        'localPwTitle', 'localPwPolicyOnce', 'localPwPolicy1h', 'localPwPolicy1d', 'localPwPolicyPermanent',
        'localPwGenerate', 'localPwCopyPair', 'localPwRemoteLockedHint', 'allowRemoteLockedHint', 'localPwErrorRemoteLocked',
        'consentTitle', 'consentAllow', 'consentDeny',
      ] as const) {
        expect(LOCAL_PANEL_STRINGS[locale][key].length, `${locale}.${key}`).toBeGreaterThan(1);
      }
      for (const lenKey of ['localPwInputLabel', 'localPwTooShort', 'localPwTooLong'] as const) {
        expect(LOCAL_PANEL_STRINGS[locale][lenKey], `${locale}.${lenKey} uses chars/digits, not bytes`)
          .not.toMatch(/\bbytes?\b|字节|位元組|байт|バイト|바이트/iu);
      }
    }
  });

  it('binds copyable local password to confirmed generation and clears stale plaintext on rotation or disconnect', async () => {
    const makeEl = (tag: string) => {
      const attrs = new Map<string, string>();
      const node: Record<string, any> = {
        tagName: tag.toUpperCase(),
        className: '',
        hidden: false,
        disabled: false,
        value: '',
        type: '',
        textContent: '',
        title: '',
        style: {},
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        removeAttribute: (k: string) => attrs.delete(k),
        addEventListener: () => {},
        appendChild: () => {},
        querySelectorAll: () => [],
        focus: () => {},
      };
      return node;
    };
    const byId = new Map<string, Record<string, any>>();
    for (const id of [
      'nodeId', 'aboutId', 'langSelect', 'viewSetup', 'setupRelayInput', 'setupPrefillNote', 'setupAwaitBanner',
      'setupStepText', 'setupError', 'setupManualForm', 'setupManualToggleBtn', 'setupBrowserBtn', 'setupBindSubmitBtn',
      'statusPill', 'statusText', 'pausedBanner', 'offlineBanner', 'serverBanner', 'serverText', 'allowSwitch',
      'swOn', 'swOff', 'allowHelp', 'navBadge', 'count', 'stopAll', 'deviceName', 'aboutVersion', 'aboutDevice',
      'permsCard', 'topGrid', 'permRows', 'localPwCard', 'localPwPill', 'localPwStatusText', 'localPwPolicy',
      'localPwInput', 'localPwErr', 'localPwToggleBtn', 'localPwSetBtn', 'localPwGenBtn', 'localPwClearBtn',
      'localPwCopyBtn', 'daemonCard', 'list', 'trafficTotal', 'trafficHomeTotal', 'trafficError', 'trafficHistory',
      'consentModal', 'consentDialog', 'consentRequester', 'consentModeBadge', 'consentTimer', 'consentAllowBtn',
      'consentDenyBtn', 'modal', 'dialog', 'daemonBindModal', 'daemonBindForm', 'daemonLogsModal', 'daemonLogsDialog',
      'copy', 'resume', 'cancel', 'confirmAction', 'daemonStart', 'daemonStop', 'daemonRestart',
      'daemonAutostartSwitch', 'daemonBindBtn', 'daemonBindCancel', 'daemonBindSubmit', 'daemonLogsBtn',
      'daemonLogsRefresh', 'daemonLogsClose', 'daemonOpenWeb', 'share', 'manage', 'toast',
    ]) {
      const el = makeEl('div');
      if (id === 'localPwPolicy') el.value = 'once';
      if (id === 'consentModal' || id === 'modal' || id === 'daemonBindModal' || id === 'daemonLogsModal') el.hidden = true;
      byId.set(id, el);
    }

    let currentState: Record<string, any> = {
      publicNodeId: '1234567890',
      paused: false,
      connections: [],
      localPassword: { enabled: false },
      pendingConsents: [],
    };
    let stateShouldFail = false;
    let storedSecret: { password: string; generation: number } | null = null;
    const copiedTexts: string[] = [];
    const intervals: Array<() => void> = [];

    const mockFetch = async (url: string, init?: { method?: string; body?: string }) => {
      if (url === '/api/state') {
        if (stateShouldFail) throw new Error('network down');
        return { ok: true, status: 200, json: async () => currentState };
      }
      if (url === '/api/action' && init?.method === 'POST') {
        const body = JSON.parse(init.body ?? '{}');
        if (body.action === 'local_password_set') {
          storedSecret = { password: body.password, generation: 1 };
          const lp = { enabled: true, policy: body.policy, generation: 1, claimed: false, hasStoredPassword: true };
          currentState = { ...currentState, localPassword: lp };
          return { ok: true, status: 200, json: async () => ({ ok: true, localPassword: lp }) };
        }
        if (body.action === 'local_password_reveal') {
          if (storedSecret && currentState.localPassword?.generation === storedSecret.generation) {
            return {
              ok: true,
              status: 200,
              json: async () => ({ ok: true, password: storedSecret!.password, generation: storedSecret!.generation }),
            };
          }
          return { ok: false, status: 404, json: async () => ({ ok: false, error: 'not_found' }) };
        }
      }
      return { ok: false, status: 400, json: async () => ({ ok: false }) };
    };

    const sandbox: Record<string, any> = {
      B: {
        publicNodeId: '1234567890',
        manageUrl: 'https://example.test/?m=1',
        shareUrl: 'https://example.test/?s=1',
        csrf: 'c',
        csrfHeader: 'x-aidesk-csrf',
        statePath: '/api/state',
        daemonLogsPath: '/api/daemon/logs',
        actionPath: '/api/action',
        externalPath: '/open-external',
        settingsPath: '/open-settings',
        langKey: 'aidesk-local-lang',
        actions: { PAUSE: 'pause', RESUME: 'resume', STOP_ALL: 'stop_all', DISCONNECT: 'disconnect' },
        daemonActions: { START: 's', STOP: 'st', RESTART: 'r', BIND: 'b', ENABLE_AUTOSTART: 'e', DISABLE_AUTOSTART: 'd' },
        daemonAutostart: { ENABLED: 'enabled', DISABLED: 'disabled', UNAVAILABLE: 'unavailable' },
        daemonConn: { CONNECTED: 'connected', CONNECTING: 'connecting', DISCONNECTED: 'disconnected', UNKNOWN: 'unknown' },
        daemonReason: { NO_ACTIVE_USER: 'no_active_user' },
        daemonSource: { BUNDLE: 'bundle', CLI: 'cli', NONE: 'none' },
        modes: { VIEW: 'view', CONTROL: 'control' },
      },
      document: {
        documentElement: { lang: 'en' },
        body: {},
        activeElement: null,
        getElementById: (id: string) => byId.get(id) ?? null,
        querySelectorAll: () => [],
        createElement: makeEl,
        createElementNS: (_ns: string, tag: string) => makeEl(tag),
        addEventListener: () => {},
      },
      window: { location: { reload: () => {} } },
      navigator: {
        languages: ['en'],
        language: 'en',
        clipboard: { writeText: async (text: string) => { copiedTexts.push(text); } },
      },
      fetch: mockFetch,
      TextEncoder,
      URL,
      setInterval: (fn: () => void) => { intervals.push(fn); return intervals.length; },
      setTimeout,
      clearTimeout,
      Date,
      Number,
      String,
      Boolean,
      Array,
      Object,
      JSON,
      Math,
      Promise,
      Error,
      Uint32Array,
      RegExp,
    };

    const fullScript = `${uiLocaleEmbedSource()}\n${localPanelStringsEmbedSource()}\n${LOCAL_PANEL_PAGE_SCRIPT}`;
    runInNewContext(fullScript, sandbox, { timeout: 2_000 });
    await new Promise((r) => setTimeout(r, 20));

    // Set password -> binds plaintext to generation 1 and enables Copy button.
    byId.get('localPwInput')!.value = 'StrongPassword123';
    await byId.get('localPwSetBtn')!.onclick();
    await new Promise((r) => setTimeout(r, 20));
    expect(byId.get('localPwCopyBtn')!.hidden).toBe(false);
    await byId.get('localPwCopyBtn')!.onclick();
    await new Promise((r) => setTimeout(r, 10));
    expect(copiedTexts).toEqual(['ID: 123 456 7890 Password: StrongPassword123']);

    // Second panel rotates password (generation 1 -> 2, still enabled=true).
    currentState = {
      ...currentState,
      localPassword: { enabled: true, policy: '1h', generation: 2, claimed: false },
    };
    await intervals[1](); // trigger load()
    await new Promise((r) => setTimeout(r, 20));
    expect(byId.get('localPwCopyBtn')!.hidden).toBe(true);
    await byId.get('localPwCopyBtn')!.onclick();
    expect(copiedTexts).toHaveLength(1);

    // Re-bind gen 3, then simulate offline failure & missing host secret -> Copy disabled without stale cache fallback.
    currentState = { ...currentState, localPassword: { enabled: true, policy: 'once', generation: 3, claimed: false, hasStoredPassword: true } };
    const origFetch = sandbox.fetch;
    sandbox.fetch = async (url: string, init?: { method?: string; body?: string }) => {
      if (url === '/api/action' && init?.method === 'POST') {
        const body = JSON.parse(init.body ?? '{}');
        if (body.action === 'local_password_set') {
          storedSecret = { password: body.password, generation: 3 };
          const lp = { enabled: true, policy: 'once', generation: 3, claimed: false, hasStoredPassword: true };
          currentState = { ...currentState, localPassword: lp };
          return { ok: true, status: 200, json: async () => ({ ok: true, localPassword: lp }) };
        }
      }
      return origFetch(url, init);
    };
    byId.get('localPwInput')!.value = 'AnotherStrongPass456';
    await byId.get('localPwSetBtn')!.onclick();
    await new Promise((r) => setTimeout(r, 20));
    expect(byId.get('localPwCopyBtn')!.hidden).toBe(false);

    stateShouldFail = true;
    await intervals[1]();
    await new Promise((r) => setTimeout(r, 20));
    expect(byId.get('localPwCopyBtn')!.hidden).toBe(true);
    await byId.get('localPwCopyBtn')!.onclick();
    expect(copiedTexts).toHaveLength(1);

    stateShouldFail = false;
    storedSecret = null;
    currentState = { ...currentState, localPassword: { enabled: true, policy: 'once', generation: 3, claimed: false, hasStoredPassword: false } };
    await intervals[1]();
    await new Promise((r) => setTimeout(r, 20));
    expect(byId.get('localPwCopyBtn')!.hidden).toBe(true);
    await byId.get('localPwCopyBtn')!.onclick();
    expect(copiedTexts).toHaveLength(1);
  });

  it('never lets an older POST response revert a newer polled password generation or enable stale copy when follow-up GET hangs', async () => {
    const makeEl = (tag: string) => {
      const attrs = new Map<string, string>();
      return {
        tagName: tag.toUpperCase(),
        className: '',
        hidden: false,
        disabled: false,
        value: '',
        type: '',
        textContent: '',
        title: '',
        style: {},
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        removeAttribute: (k: string) => attrs.delete(k),
        addEventListener: () => {},
        appendChild: () => {},
        querySelectorAll: () => [],
        focus: () => {},
      } as Record<string, any>;
    };
    const byId = new Map<string, Record<string, any>>();
    for (const id of [
      'nodeId', 'aboutId', 'langSelect', 'viewSetup', 'setupRelayInput', 'setupPrefillNote', 'setupAwaitBanner',
      'setupStepText', 'setupError', 'setupManualForm', 'setupManualToggleBtn', 'setupBrowserBtn', 'setupBindSubmitBtn',
      'statusPill', 'statusText', 'pausedBanner', 'offlineBanner', 'serverBanner', 'serverText', 'allowSwitch',
      'swOn', 'swOff', 'allowHelp', 'navBadge', 'count', 'stopAll', 'deviceName', 'aboutVersion', 'aboutDevice',
      'permsCard', 'topGrid', 'permRows', 'localPwCard', 'localPwPill', 'localPwStatusText', 'localPwPolicy',
      'localPwInput', 'localPwErr', 'localPwToggleBtn', 'localPwSetBtn', 'localPwGenBtn', 'localPwClearBtn',
      'localPwCopyBtn', 'daemonCard', 'list', 'trafficTotal', 'trafficHomeTotal', 'trafficError', 'trafficHistory',
      'consentModal', 'consentDialog', 'consentRequester', 'consentModeBadge', 'consentTimer', 'consentAllowBtn',
      'consentDenyBtn', 'modal', 'dialog', 'daemonBindModal', 'daemonBindForm', 'daemonLogsModal', 'daemonLogsDialog',
      'copy', 'resume', 'cancel', 'confirmAction', 'daemonStart', 'daemonStop', 'daemonRestart',
      'daemonAutostartSwitch', 'daemonBindBtn', 'daemonBindCancel', 'daemonBindSubmit', 'daemonLogsBtn',
      'daemonLogsRefresh', 'daemonLogsClose', 'daemonOpenWeb', 'share', 'manage', 'toast',
    ]) {
      const el = makeEl('div');
      if (id === 'localPwPolicy') el.value = 'once';
      if (id === 'consentModal' || id === 'modal' || id === 'daemonBindModal' || id === 'daemonLogsModal') el.hidden = true;
      byId.set(id, el);
    }

    let currentState: Record<string, any> = {
      publicNodeId: '1234567890',
      paused: false,
      connections: [],
      localPassword: { enabled: false },
      pendingConsents: [],
    };
    let resolvePost!: (val: any) => void;
    let hangNextState = false;
    let resolveHungState: ((val: any) => void) | null = null;
    const copiedTexts: string[] = [];
    const intervals: Array<() => void> = [];

    const sandbox: Record<string, any> = {
      B: {
        publicNodeId: '1234567890',
        manageUrl: 'https://example.test/?m=1',
        shareUrl: 'https://example.test/?s=1',
        csrf: 'c',
        csrfHeader: 'x-aidesk-csrf',
        statePath: '/api/state',
        daemonLogsPath: '/api/daemon/logs',
        actionPath: '/api/action',
        externalPath: '/open-external',
        settingsPath: '/open-settings',
        langKey: 'aidesk-local-lang',
        actions: { PAUSE: 'pause', RESUME: 'resume', STOP_ALL: 'stop_all', DISCONNECT: 'disconnect' },
        daemonActions: { START: 's', STOP: 'st', RESTART: 'r', BIND: 'b', ENABLE_AUTOSTART: 'e', DISABLE_AUTOSTART: 'd' },
        daemonAutostart: { ENABLED: 'enabled', DISABLED: 'disabled', UNAVAILABLE: 'unavailable' },
        daemonConn: { CONNECTED: 'connected', CONNECTING: 'connecting', DISCONNECTED: 'disconnected', UNKNOWN: 'unknown' },
        daemonReason: { NO_ACTIVE_USER: 'no_active_user' },
        daemonSource: { BUNDLE: 'bundle', CLI: 'cli', NONE: 'none' },
        modes: { VIEW: 'view', CONTROL: 'control' },
      },
      document: {
        documentElement: { lang: 'en' },
        body: {},
        activeElement: null,
        getElementById: (id: string) => byId.get(id) ?? null,
        querySelectorAll: () => [],
        createElement: makeEl,
        createElementNS: (_ns: string, tag: string) => makeEl(tag),
        addEventListener: () => {},
      },
      window: { location: { reload: () => {} } },
      navigator: {
        languages: ['en'],
        language: 'en',
        clipboard: { writeText: async (text: string) => { copiedTexts.push(text); } },
      },
      fetch: async (url: string, init?: { method?: string }) => {
        if (url === '/api/state') {
          if (hangNextState) {
            return new Promise((resolve) => { resolveHungState = resolve; });
          }
          return { ok: true, status: 200, json: async () => currentState };
        }
        if (url === '/api/action' && init?.method === 'POST') {
          return new Promise((resolve) => { resolvePost = resolve; });
        }
        return { ok: false, status: 400, json: async () => ({ ok: false }) };
      },
      TextEncoder,
      URL,
      setInterval: (fn: () => void) => { intervals.push(fn); return intervals.length; },
      setTimeout,
      clearTimeout,
      Date,
      Number,
      String,
      Boolean,
      Array,
      Object,
      JSON,
      Math,
      Promise,
      Error,
      Uint32Array,
      RegExp,
    };

    const fullScript = `${uiLocaleEmbedSource()}\n${localPanelStringsEmbedSource()}\n${LOCAL_PANEL_PAGE_SCRIPT}`;
    runInNewContext(fullScript, sandbox, { timeout: 2_000 });
    await new Promise((r) => setTimeout(r, 20));

    // Start POST on Panel A for generation 1 (held pending).
    byId.get('localPwInput')!.value = 'OldSecretGen12';
    const postFlow = byId.get('localPwSetBtn')!.onclick();
    await new Promise((r) => setTimeout(r, 10));

    // Before POST completes, polling GET observes Panel B's newer rotation (generation 2, permanent).
    currentState = {
      ...currentState,
      localPassword: { enabled: true, policy: 'permanent', generation: 2, claimed: false },
    };
    await intervals[1]();
    await new Promise((r) => setTimeout(r, 15));
    expect(byId.get('localPwStatusText')!.textContent).toBe(LOCAL_PANEL_STRINGS.en.localPwPermanentActive);

    // Hang the follow-up GET triggered after POST, then deliver the stale POST response (gen 1).
    hangNextState = true;
    resolvePost({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, localPassword: { enabled: true, policy: 'once', generation: 1, claimed: false } }),
    });
    await new Promise((r) => setTimeout(r, 20));

    // Even with follow-up GET hung and tick() firing, stale POST never reverts UI to gen 1 and copy stays disabled.
    intervals[0]();
    expect(byId.get('localPwStatusText')!.textContent).toBe(LOCAL_PANEL_STRINGS.en.localPwPermanentActive);
    expect(byId.get('localPwCopyBtn')!.hidden).toBe(true);
    expect(byId.get('localPwCopyBtn')!.disabled).toBe(true);
    await byId.get('localPwCopyBtn')!.onclick();
    expect(copiedTexts).toEqual([]);

    if (resolveHungState) resolveHungState({ ok: true, status: 200, json: async () => currentState });
    await postFlow;
    expect(byId.get('localPwCopyBtn')!.hidden).toBe(true);
  });

  it('renders Setup QR SVG, Anonymous Try button, and live Home Unclaimed QR Claim transitions cleanly in ES2019', async () => {
    const makeEl = (tag: string) => {
      const attrs = new Map<string, string>();
      const children: any[] = [];
      return {
        tagName: tag.toUpperCase(),
        className: '',
        hidden: false,
        disabled: false,
        value: '',
        type: '',
        _textContent: '',
        get textContent() { return this._textContent; },
        set textContent(v: string) { this._textContent = String(v); children.length = 0; },
        title: '',
        style: {},
        children,
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        removeAttribute: (k: string) => attrs.delete(k),
        addEventListener: () => {},
        appendChild: (c: any) => { children.push(c); return c; },
        querySelectorAll: () => [],
        focus: () => {},
      } as Record<string, any>;
    };
    const byId = new Map<string, Record<string, any>>();
    for (const id of [
      'nodeId', 'aboutId', 'langSelect', 'navSetup', 'navHome', 'navTraffic',
      'viewSetup', 'setupRelayInput', 'setupPrefillNote', 'setupAwaitBanner',
      'setupStepText', 'setupError', 'setupManualForm', 'setupManualToggleBtn', 'setupBrowserBtn', 'setupBindSubmitBtn',
      'setupQrPanel', 'setupQrSvg', 'setupQrStatus', 'setupQrBtn', 'setupQrCancelBtn', 'setupAnonBtn',
      'claimBanner', 'claimCard', 'claimQrBody', 'claimQrSvg', 'claimQrStatus', 'claimQrStartBtn', 'claimQrCancelBtn', 'claimQrErr',
      'statusPill', 'statusText', 'pausedBanner', 'offlineBanner', 'serverBanner', 'serverText', 'allowSwitch',
      'swOn', 'swOff', 'allowHelp', 'navBadge', 'count', 'stopAll', 'deviceName', 'aboutVersion', 'aboutDevice',
      'permsCard', 'topGrid', 'permRows', 'localPwCard', 'localPwPill', 'localPwStatusText', 'localPwPolicy',
      'localPwInput', 'localPwErr', 'localPwToggleBtn', 'localPwSetBtn', 'localPwGenBtn', 'localPwClearBtn',
      'localPwCopyBtn', 'daemonCard', 'list', 'trafficTotal', 'trafficHomeTotal', 'trafficError', 'trafficHistory',
      'consentModal', 'consentDialog', 'consentRequester', 'consentModeBadge', 'consentTimer', 'consentAllowBtn',
      'consentDenyBtn', 'modal', 'dialog', 'daemonBindModal', 'daemonBindForm', 'daemonLogsModal', 'daemonLogsDialog',
      'copy', 'resume', 'cancel', 'confirmAction', 'daemonStart', 'daemonStop', 'daemonRestart',
      'daemonAutostartSwitch', 'daemonBindBtn', 'daemonBindCancel', 'daemonBindSubmit', 'daemonLogsBtn',
      'daemonLogsRefresh', 'daemonLogsClose', 'daemonOpenWeb', 'share', 'manage', 'toast',
    ]) {
      const el = makeEl('div');
      if (id === 'setupRelayInput') el.value = 'https://app.im.codes';
      if (id === 'localPwPolicy') el.value = 'once';
      if (id === 'consentModal' || id === 'modal' || id === 'daemonBindModal' || id === 'daemonLogsModal') el.hidden = true;
      byId.set(id, el);
    }

    let currentState: Record<string, any> = {
      publicNodeId: '',
      paused: false,
      connections: [],
      setup: {
        setupRequired: true,
        step: 'idle',
        prefilledRelayUrl: 'https://app.im.codes',
        qrLogin: {
          status: 'pending',
          qrUrl: 'https://app.im.codes/qr-auth?s=s1&t=t1',
          qrSize: 33,
          qrPath: 'M0 0h1v1H0z',
        },
      },
    };
    const postedActions: any[] = [];
    const intervals: Array<() => Promise<void> | void> = [];

    const sandbox: Record<string, any> = {
      B: {
        publicNodeId: '',
        manageUrl: '',
        shareUrl: '',
        csrf: 'c',
        csrfHeader: 'x-aidesk-csrf',
        statePath: '/api/state',
        daemonLogsPath: '/api/daemon/logs',
        actionPath: '/api/action',
        externalPath: '/open-external',
        settingsPath: '/open-settings',
        langKey: 'aidesk-local-lang',
        actions: {
          PAUSE: 'pause',
          RESUME: 'resume',
          STOP_ALL: 'stop_all',
          DISCONNECT: 'disconnect',
          QR_CLAIM_START: 'qr_claim_start',
          QR_CLAIM_REFRESH: 'qr_claim_refresh',
          QR_CLAIM_CANCEL: 'qr_claim_cancel',
        },
        setupActions: {
          START_BROWSER_AUTH: 'setupStartBrowserAuth',
          CANCEL_BROWSER_AUTH: 'setupCancelBrowserAuth',
          BIND_MANUAL: 'setupBindManual',
          ANONYMOUS_EXPERIENCE: 'setupAnonymousExperience',
          START_QR_LOGIN: 'setupStartQrLogin',
          CANCEL_QR_LOGIN: 'setupCancelQrLogin',
        },
        setupSteps: {
          IDLE: 'idle',
          AWAITING_BROWSER: 'awaiting_browser',
          EXCHANGING_NONCE: 'exchanging_nonce',
          BINDING_DAEMON: 'binding_daemon',
          ENROLLING_NODE: 'enrolling_node',
          ANONYMOUS_ENROLLING: 'anonymous_enrolling',
          STARTING_RUNTIME: 'starting_runtime',
          COMPLETED: 'completed',
          FAILED: 'failed',
        },
        daemonActions: { START: 's', STOP: 'st', RESTART: 'r', BIND: 'b', ENABLE_AUTOSTART: 'e', DISABLE_AUTOSTART: 'd' },
        daemonAutostart: { ENABLED: 'enabled', DISABLED: 'disabled', UNAVAILABLE: 'unavailable' },
        daemonConn: { CONNECTED: 'connected', CONNECTING: 'connecting', DISCONNECTED: 'disconnected', UNKNOWN: 'unknown' },
        daemonReason: { NO_ACTIVE_USER: 'no_active_user' },
        daemonSource: { BUNDLE: 'bundle', CLI: 'cli', NONE: 'none' },
        modes: { VIEW: 'view', CONTROL: 'control' },
      },
      document: {
        documentElement: { lang: 'en' },
        body: {},
        activeElement: null,
        getElementById: (id: string) => byId.get(id) ?? null,
        querySelectorAll: () => [],
        createElement: makeEl,
        createElementNS: (_ns: string, tag: string) => makeEl(tag),
        addEventListener: () => {},
      },
      window: { location: { reload: () => {} } },
      navigator: { languages: ['en'], language: 'en' },
      fetch: async (url: string, init?: { method?: string; body?: string }) => {
        if (url === '/api/state') {
          return { ok: true, status: 200, json: async () => currentState };
        }
        if (url === '/api/action' && init?.method === 'POST') {
          postedActions.push(JSON.parse(init.body ?? '{}'));
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        return { ok: false, status: 400, json: async () => ({ ok: false }) };
      },
      TextEncoder,
      URL,
      setInterval: (fn: () => void) => { intervals.push(fn); return intervals.length; },
      setTimeout,
      clearTimeout,
      Date,
      Number,
      String,
      Boolean,
      Array,
      Object,
      JSON,
      Math,
      Promise,
      Error,
      Uint32Array,
      RegExp,
    };

    const fullScript = `${uiLocaleEmbedSource()}\n${localPanelStringsEmbedSource()}\n${LOCAL_PANEL_PAGE_SCRIPT}`;
    runInNewContext(fullScript, sandbox, { timeout: 2_000 });
    await new Promise((r) => setTimeout(r, 20));

    // Setup QR SVG rendered via createElementNS
    expect(byId.get('setupQrPanel')!.hidden).toBe(false);
    expect(byId.get('setupQrSvg')!.children.length).toBe(1);
    expect(byId.get('setupQrSvg')!.children[0].tagName).toBe('SVG');
    expect(byId.get('setupQrSvg')!.children[0].children[0].getAttribute('d')).toBe('M0 0h1v1H0z');
    expect(byId.get('claimCard')!.hidden).toBe(true);

    // Click Anonymous button triggers ANONYMOUS_EXPERIENCE
    await byId.get('setupAnonBtn')!.onclick();
    expect(postedActions.some((a) => a.action === 'setupAnonymousExperience')).toBe(true);

    // Switch to Home in unclaimed state with pending qrClaim
    currentState = {
      publicNodeId: '1234567890',
      paused: false,
      connections: [],
      claimState: 'unclaimed',
      qrClaim: {
        status: 'pending',
        qrUrl: 'https://app.im.codes/qr-auth?s=s2&t=t2',
        qrSize: 37,
        qrPath: 'M1 1h2v2H1z',
      },
    };
    await intervals[1]();
    await new Promise((r) => setTimeout(r, 15));
    expect(byId.get('claimBanner')!.hidden).toBe(false);
    expect(byId.get('claimCard')!.hidden).toBe(false);
    expect(byId.get('claimQrBody')!.hidden).toBe(false);
    expect(byId.get('claimQrSvg')!.children[0].children[0].getAttribute('d')).toBe('M1 1h2v2H1z');

    // Active RD connection hides claimCard and clears claimQrSvg immediately
    currentState = {
      publicNodeId: '1234567890',
      paused: false,
      connections: [{ id: 'rd-1', label: 'Guest', connectedAt: 1, mode: 'control' }],
      claimState: 'unclaimed',
      qrClaim: {
        status: 'pending',
        qrUrl: 'https://app.im.codes/qr-auth?s=s2&t=t2',
        qrSize: 37,
        qrPath: 'M1 1h2v2H1z',
      },
    };
    await intervals[1]();
    await new Promise((r) => setTimeout(r, 15));
    expect(byId.get('claimCard')!.hidden).toBe(true);
    expect(byId.get('claimQrSvg')!.hidden).toBe(true);
    expect(byId.get('claimQrSvg')!.children.length).toBe(0);

    // Disconnecting restores claimCard while still unclaimed
    currentState = {
      publicNodeId: '1234567890',
      paused: false,
      connections: [],
      claimState: 'unclaimed',
    };
    await intervals[1]();
    await new Promise((r) => setTimeout(r, 15));
    expect(byId.get('claimCard')!.hidden).toBe(false);

    // Transition to claimed hides banner/card and shows toast
    currentState = {
      publicNodeId: '1234567890',
      paused: false,
      connections: [],
      claimState: 'claimed',
    };
    await intervals[1]();
    await new Promise((r) => setTimeout(r, 15));
    expect(byId.get('claimBanner')!.hidden).toBe(true);
    expect(byId.get('claimCard')!.hidden).toBe(true);
    expect(byId.get('toast')!.textContent).toBe(LOCAL_PANEL_STRINGS.en.claimQrSuccess);
  });

  it('generates alphanumeric-only passwords, rejects symbols, reveals stored password, and locks controls during control connections', async () => {
    const makeEl = (tag: string) => {
      const attrs = new Map<string, string>();
      const node: Record<string, any> = {
        tagName: tag.toUpperCase(),
        className: '',
        hidden: false,
        disabled: false,
        value: '',
        type: '',
        textContent: '',
        title: '',
        style: {},
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        removeAttribute: (k: string) => attrs.delete(k),
        addEventListener: () => {},
        appendChild: () => {},
        focus: () => {},
        select: () => {},
      };
      return node;
    };
    const byId = new Map<string, Record<string, any>>();
    for (const id of [
      'nodeId', 'aboutId', 'langSelect', 'viewSetup', 'setupRelayInput', 'setupPrefillNote', 'setupAwaitBanner',
      'setupStepText', 'setupError', 'setupManualForm', 'setupManualToggleBtn', 'setupBrowserBtn', 'setupBindSubmitBtn',
      'statusPill', 'statusText', 'pausedBanner', 'offlineBanner', 'serverBanner', 'serverText', 'allowSwitch',
      'swOn', 'swOff', 'allowHelp', 'navBadge', 'count', 'stopAll', 'deviceName', 'aboutVersion', 'aboutDevice',
      'permsCard', 'topGrid', 'permRows', 'localPwCard', 'localPwPill', 'localPwStatusText', 'localPwPolicy',
      'localPwInput', 'localPwLockedHint', 'localPwErr', 'localPwToggleBtn', 'localPwSetBtn', 'localPwGenBtn',
      'localPwClearBtn', 'localPwCopyBtn', 'daemonCard', 'list', 'trafficTotal', 'trafficHomeTotal', 'trafficError',
      'trafficHistory', 'consentModal', 'consentDialog', 'consentRequester', 'consentModeBadge', 'consentTimer',
      'consentAllowBtn', 'consentDenyBtn', 'modal', 'dialog', 'daemonBindModal', 'daemonBindForm', 'daemonLogsModal',
      'daemonLogsDialog', 'copy', 'resume', 'cancel', 'confirmAction', 'daemonStart', 'daemonStop', 'daemonRestart',
      'daemonAutostartSwitch', 'daemonBindBtn', 'daemonBindCancel', 'daemonBindSubmit', 'daemonLogsBtn',
      'daemonLogsRefresh', 'daemonLogsClose', 'daemonOpenWeb', 'share', 'manage', 'toast',
    ]) {
      const el = makeEl('div');
      if (id === 'localPwPolicy') el.value = 'permanent';
      if (id === 'consentModal' || id === 'modal' || id === 'daemonBindModal' || id === 'daemonLogsModal') el.hidden = true;
      byId.set(id, el);
    }

    let currentState: Record<string, any> = {
      publicNodeId: '1234567890',
      paused: false,
      connections: [],
      localPassword: { enabled: true, policy: 'permanent', generation: 7, hasStoredPassword: true, remoteControlLocked: false },
      pendingConsents: [],
    };
    const postedActions: Array<Record<string, any>> = [];
    const copiedTexts: string[] = [];
    const intervals: Array<() => Promise<void> | void> = [];

    const sandbox: Record<string, any> = {
      B: {
        publicNodeId: '1234567890',
        manageUrl: 'https://example.test/?m=1',
        shareUrl: 'https://example.test/?s=1',
        csrf: 'c',
        csrfHeader: 'x-aidesk-csrf',
        statePath: '/api/state',
        daemonLogsPath: '/api/daemon/logs',
        actionPath: '/api/action',
        externalPath: '/open-external',
        settingsPath: '/open-settings',
        langKey: 'aidesk-local-lang',
        actions: { PAUSE: 'pause', RESUME: 'resume', STOP_ALL: 'stop_all', DISCONNECT: 'disconnect' },
        daemonActions: { START: 's', STOP: 'st', RESTART: 'r', BIND: 'b', ENABLE_AUTOSTART: 'e', DISABLE_AUTOSTART: 'd' },
        daemonAutostart: { ENABLED: 'enabled', DISABLED: 'disabled', UNAVAILABLE: 'unavailable' },
        daemonConn: { CONNECTED: 'connected', CONNECTING: 'connecting', DISCONNECTED: 'disconnected', UNKNOWN: 'unknown' },
        daemonReason: { NO_ACTIVE_USER: 'no_active_user' },
        daemonSource: { BUNDLE: 'bundle', CLI: 'cli', NONE: 'none' },
        modes: { VIEW: 'view', CONTROL: 'control' },
      },
      document: {
        documentElement: { lang: 'en' },
        body: {},
        activeElement: null,
        getElementById: (id: string) => byId.get(id) ?? null,
        querySelectorAll: () => [],
        createElement: makeEl,
        createElementNS: (_ns: string, tag: string) => makeEl(tag),
        addEventListener: () => {},
        execCommand: () => false,
      },
      window: {
        location: { reload: () => {} },
        crypto: {
          getRandomValues: (arr: Uint32Array) => {
            for (let i = 0; i < arr.length; i += 1) arr[i] = Math.floor(Math.random() * 0x1_0000_0000);
            return arr;
          },
        },
      },
      navigator: {
        language: 'en-US',
        clipboard: { writeText: async (text: string) => { copiedTexts.push(text); } },
      },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      fetch: async (url: string, init?: { method?: string; body?: string }) => {
        if (url === '/api/state') {
          return { ok: true, status: 200, json: async () => currentState };
        }
        if (url === '/api/action' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body || '{}'));
          postedActions.push(body);
          if (body.action === 'local_password_reveal') {
            return { ok: true, status: 200, json: async () => ({ ok: true, password: 'DefaultAutoPw99', generation: 7 }) };
          }
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      },
      setInterval: (fn: () => void) => { intervals.push(fn); return intervals.length; },
      setTimeout: (fn: () => void) => { return 0; },
      clearTimeout: () => {},
      URL,
      Uint32Array,
      Promise,
      Error,
      RegExp,
      Object,
    };

    const fullScript = `${uiLocaleEmbedSource()}\n${localPanelStringsEmbedSource()}\n${LOCAL_PANEL_PAGE_SCRIPT}`;
    runInNewContext(fullScript, sandbox, { timeout: 2_000 });
    await new Promise((r) => setTimeout(r, 20));

    // Stored default password makes Copy visible immediately without putting plaintext into /api/state
    expect(byId.get('localPwCopyBtn')!.hidden).toBe(false);
    expect(byId.get('localPwCopyBtn')!.disabled).toBe(false);
    expect(byId.get('localPwInput')!.value).toBe('');

    // Clicking Show fetches local_password_reveal and reveals plaintext
    await byId.get('localPwToggleBtn')!.onclick();
    await new Promise((r) => setTimeout(r, 20));
    expect(postedActions.some((a) => a.action === 'local_password_reveal')).toBe(true);
    expect(byId.get('localPwInput')!.value).toBe('DefaultAutoPw99');
    expect(byId.get('localPwInput')!.type).toBe('text');

    // Clicking Hide clears server-revealed plaintext from the input
    byId.get('localPwToggleBtn')!.onclick();
    expect(byId.get('localPwInput')!.value).toBe('');
    expect(byId.get('localPwInput')!.type).toBe('password');

    // Generate random produces 12 alphanumeric chars with upper + lower + digit + >=8 distinct
    for (let i = 0; i < 10; i += 1) {
      byId.get('localPwGenBtn')!.onclick();
      const generated = byId.get('localPwInput')!.value;
      expect(generated).toMatch(/^[A-Za-z0-9]{12}$/);
      expect(generated).toMatch(/[A-Z]/);
      expect(generated).toMatch(/[a-z]/);
      expect(generated).toMatch(/[0-9]/);
      expect(new Set([...generated]).size).toBeGreaterThanOrEqual(8);
    }

    // Length boundaries (7 rejected, 8 & 32 accepted, 33 rejected) and non-alphanumeric rejection without POST
    const postCountBefore = postedActions.length;
    byId.get('localPwInput')!.value = 'Ab12345';
    byId.get('localPwSetBtn')!.onclick();
    expect(byId.get('localPwErr')!.hidden).toBe(false);
    expect(byId.get('localPwErr')!.textContent).toBe(LOCAL_PANEL_STRINGS.en.localPwTooShort);

    byId.get('localPwInput')!.value = 'A'.repeat(33);
    byId.get('localPwSetBtn')!.onclick();
    expect(byId.get('localPwErr')!.hidden).toBe(false);
    expect(byId.get('localPwErr')!.textContent).toBe(LOCAL_PANEL_STRINGS.en.localPwTooLong);

    for (const invalidPw of ['Has_Underscore12', 'Has!SpecialChar1', 'Has Space Inside1']) {
      byId.get('localPwInput')!.value = invalidPw;
      byId.get('localPwSetBtn')!.onclick();
      expect(byId.get('localPwErr')!.hidden).toBe(false);
      expect(byId.get('localPwErr')!.textContent).toBe(LOCAL_PANEL_STRINGS.en.localPwInvalidChars);
    }
    expect(postedActions.length).toBe(postCountBefore);

    // 8-char and 32-char alphanumeric passwords pass client validation and dispatch local_password_set
    byId.get('localPwInput')!.value = 'Abc12345';
    byId.get('localPwSetBtn')!.onclick();
    await new Promise((r) => setTimeout(r, 20));
    expect(postedActions.some((a) => a.action === 'local_password_set' && a.password === 'Abc12345')).toBe(true);

    const exact32 = 'Abcd1234Efgh5678Ijkl9012Mnop3456';
    byId.get('localPwInput')!.value = exact32;
    byId.get('localPwSetBtn')!.onclick();
    await new Promise((r) => setTimeout(r, 20));
    expect(postedActions.some((a) => a.action === 'local_password_set' && a.password === exact32)).toBe(true);

    // View-only connection MUST NOT lock password controls or allowSwitch
    currentState = {
      ...currentState,
      connections: [{ id: 'rd-view', label: 'Viewer', connectedAt: 1, mode: 'view' }],
      localPassword: { enabled: true, policy: 'permanent', generation: 7, hasStoredPassword: true, remoteControlLocked: false },
    };
    await intervals[1]();
    await new Promise((r) => setTimeout(r, 20));
    expect(byId.get('allowSwitch')!.disabled).toBe(false);
    expect(byId.get('localPwSetBtn')!.disabled).toBe(false);
    expect(byId.get('localPwLockedHint')!.hidden).toBe(true);

    // Active control connection MUST lock allowSwitch + all password controls and hide/clear reveal
    currentState = {
      ...currentState,
      connections: [{ id: 'rd-ctrl', label: 'Controller', connectedAt: 1, mode: 'control' }],
      localPassword: { enabled: true, policy: 'permanent', generation: 7, hasStoredPassword: true, remoteControlLocked: true },
    };
    await intervals[1]();
    await new Promise((r) => setTimeout(r, 20));
    expect(byId.get('allowSwitch')!.disabled).toBe(true);
    expect(byId.get('allowHelp')!.textContent).toBe(LOCAL_PANEL_STRINGS.en.allowRemoteLockedHint);
    expect(byId.get('localPwLockedHint')!.hidden).toBe(false);
    expect(byId.get('localPwPolicy')!.disabled).toBe(true);
    expect(byId.get('localPwInput')!.disabled).toBe(true);
    expect(byId.get('localPwToggleBtn')!.disabled).toBe(true);
    expect(byId.get('localPwGenBtn')!.disabled).toBe(true);
    expect(byId.get('localPwSetBtn')!.disabled).toBe(true);
    expect(byId.get('localPwClearBtn')!.disabled).toBe(true);
    expect(byId.get('localPwCopyBtn')!.disabled).toBe(true);
    // Clicking locked allowSwitch or Copy sends nothing
    const actionsWhileLocked = postedActions.length;
    byId.get('allowSwitch')!.onclick();
    await byId.get('localPwCopyBtn')!.onclick();
    expect(postedActions.length).toBe(actionsWhileLocked);
  });

  it('never copies cached plaintext when control starts before poll and drops late reveal replies on lock', async () => {
    const makeEl = (tag: string) => {
      const attrs = new Map<string, string>();
      return {
        tagName: tag.toUpperCase(),
        className: '',
        hidden: false,
        disabled: false,
        value: '',
        type: '',
        textContent: '',
        title: '',
        style: {},
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        removeAttribute: (k: string) => attrs.delete(k),
        addEventListener: () => {},
        appendChild: () => {},
        focus: () => {},
        select: () => {},
      } as Record<string, any>;
    };
    const byId = new Map<string, Record<string, any>>();
    for (const id of [
      'nodeId', 'aboutId', 'langSelect', 'viewSetup', 'setupRelayInput', 'setupPrefillNote', 'setupAwaitBanner',
      'setupStepText', 'setupError', 'setupManualForm', 'setupManualToggleBtn', 'setupBrowserBtn', 'setupBindSubmitBtn',
      'statusPill', 'statusText', 'pausedBanner', 'offlineBanner', 'serverBanner', 'serverText', 'allowSwitch',
      'swOn', 'swOff', 'allowHelp', 'navBadge', 'count', 'stopAll', 'deviceName', 'aboutVersion', 'aboutDevice',
      'permsCard', 'topGrid', 'permRows', 'localPwCard', 'localPwPill', 'localPwStatusText', 'localPwPolicy',
      'localPwInput', 'localPwLockedHint', 'localPwErr', 'localPwToggleBtn', 'localPwSetBtn', 'localPwGenBtn',
      'localPwClearBtn', 'localPwCopyBtn', 'daemonCard', 'list', 'trafficTotal', 'trafficHomeTotal', 'trafficError',
      'trafficHistory', 'consentModal', 'consentDialog', 'consentRequester', 'consentModeBadge', 'consentTimer',
      'consentAllowBtn', 'consentDenyBtn', 'modal', 'dialog', 'daemonBindModal', 'daemonBindForm', 'daemonLogsModal',
      'daemonLogsDialog', 'copy', 'resume', 'cancel', 'confirmAction', 'daemonStart', 'daemonStop', 'daemonRestart',
      'daemonAutostartSwitch', 'daemonBindBtn', 'daemonBindCancel', 'daemonBindSubmit', 'daemonLogsBtn',
      'daemonLogsRefresh', 'daemonLogsClose', 'daemonOpenWeb', 'share', 'manage', 'toast',
    ]) {
      const el = makeEl('div');
      if (id === 'localPwPolicy') el.value = 'permanent';
      if (id === 'consentModal' || id === 'modal' || id === 'daemonBindModal' || id === 'daemonLogsModal') el.hidden = true;
      byId.set(id, el);
    }

    let currentState: Record<string, any> = {
      publicNodeId: '1234567890',
      paused: false,
      connections: [],
      localPassword: { enabled: true, policy: 'permanent', generation: 4, hasStoredPassword: true, remoteControlLocked: false },
      pendingConsents: [],
    };
    let serverControlActive = false;
    let holdNextReveal = false;
    let resolvePendingReveal: ((val: any) => void) | null = null;
    const copiedTexts: string[] = [];
    const intervals: Array<() => Promise<void> | void> = [];

    const sandbox: Record<string, any> = {
      B: {
        publicNodeId: '1234567890',
        manageUrl: 'https://example.test/?m=1',
        shareUrl: 'https://example.test/?s=1',
        csrf: 'c',
        csrfHeader: 'x-aidesk-csrf',
        statePath: '/api/state',
        daemonLogsPath: '/api/daemon/logs',
        actionPath: '/api/action',
        externalPath: '/open-external',
        settingsPath: '/open-settings',
        langKey: 'aidesk-local-lang',
        actions: { PAUSE: 'pause', RESUME: 'resume', STOP_ALL: 'stop_all', DISCONNECT: 'disconnect' },
        daemonActions: { START: 's', STOP: 'st', RESTART: 'r', BIND: 'b', ENABLE_AUTOSTART: 'e', DISABLE_AUTOSTART: 'd' },
        daemonAutostart: { ENABLED: 'enabled', DISABLED: 'disabled', UNAVAILABLE: 'unavailable' },
        daemonConn: { CONNECTED: 'connected', CONNECTING: 'connecting', DISCONNECTED: 'disconnected', UNKNOWN: 'unknown' },
        daemonReason: { NO_ACTIVE_USER: 'no_active_user' },
        daemonSource: { BUNDLE: 'bundle', CLI: 'cli', NONE: 'none' },
        modes: { VIEW: 'view', CONTROL: 'control' },
      },
      document: {
        documentElement: { lang: 'en' },
        body: {},
        activeElement: null,
        getElementById: (id: string) => byId.get(id) ?? null,
        querySelectorAll: () => [],
        createElement: makeEl,
        createElementNS: (_ns: string, tag: string) => makeEl(tag),
        addEventListener: () => {},
        execCommand: () => false,
      },
      window: { location: { reload: () => {} } },
      navigator: {
        language: 'en-US',
        clipboard: { writeText: async (text: string) => { copiedTexts.push(text); } },
      },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      fetch: async (url: string, init?: { method?: string; body?: string }) => {
        if (url === '/api/state') {
          return { ok: true, status: 200, json: async () => currentState };
        }
        if (url === '/api/action' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body || '{}'));
          if (body.action === 'local_password_set') {
            const lp = { enabled: true, policy: body.policy, generation: 5, hasStoredPassword: true, remoteControlLocked: false };
            currentState = { ...currentState, localPassword: lp };
            return { ok: true, status: 200, json: async () => ({ ok: true, localPassword: lp }) };
          }
          if (body.action === 'local_password_reveal') {
            if (holdNextReveal) {
              holdNextReveal = false;
              return new Promise((resolve) => { resolvePendingReveal = resolve; });
            }
            if (serverControlActive) {
              return { ok: false, status: 409, json: async () => ({ ok: false, error: 'remote_control_locked' }) };
            }
            return { ok: true, status: 200, json: async () => ({ ok: true, password: 'SecretGen5Alpha12', generation: 5 }) };
          }
        }
        return { ok: false, status: 400, json: async () => ({ ok: false }) };
      },
      setInterval: (fn: () => void) => { intervals.push(fn); return intervals.length; },
      setTimeout: () => 0,
      clearTimeout: () => {},
      URL,
      Uint32Array,
      Promise,
      Error,
      RegExp,
      Object,
    };

    const fullScript = `${uiLocaleEmbedSource()}\n${localPanelStringsEmbedSource()}\n${LOCAL_PANEL_PAGE_SCRIPT}`;
    runInNewContext(fullScript, sandbox, { timeout: 2_000 });
    await new Promise((r) => setTimeout(r, 20));

    // User sets password, then server enters active control BEFORE browser polls the updated state.
    byId.get('localPwInput')!.value = 'SecretGen5Alpha12';
    await byId.get('localPwSetBtn')!.onclick();
    await new Promise((r) => setTimeout(r, 20));

    serverControlActive = true;
    currentState = {
      ...currentState,
      connections: [{ id: 'rd-ctrl-1', label: 'Operator', connectedAt: 2, mode: 'control' }],
      localPassword: { enabled: true, policy: 'permanent', generation: 5, hasStoredPassword: false, remoteControlLocked: true },
    };
    // Click Copy while UI still thinks unlocked -> MUST call reveal, hit 409, NEVER copy cached plaintext!
    await byId.get('localPwCopyBtn')!.onclick();
    await new Promise((r) => setTimeout(r, 20));
    expect(copiedTexts).toEqual([]);
    expect(byId.get('localPwErr')!.textContent).toBe(LOCAL_PANEL_STRINGS.en.localPwErrorRemoteLocked);

    // Unlock and start a slow reveal, then let CONTROL arrive mid-flight while typed/shown text exists.
    serverControlActive = false;
    currentState = {
      ...currentState,
      connections: [],
      localPassword: { enabled: true, policy: 'permanent', generation: 5, hasStoredPassword: true, remoteControlLocked: false },
    };
    await intervals[1]();
    await new Promise((r) => setTimeout(r, 15));

    holdNextReveal = true;
    const revealFlow = byId.get('localPwToggleBtn')!.onclick();
    await new Promise((r) => setTimeout(r, 10));
    byId.get('localPwInput')!.value = 'TypedDraft123456';

    // Poll observes active CONTROL before slow reveal completes -> clears draft & invalidates pwRequestSeq.
    currentState = {
      ...currentState,
      connections: [{ id: 'rd-ctrl-2', label: 'Operator', connectedAt: 3, mode: 'control' }],
      localPassword: { enabled: true, policy: 'permanent', generation: 5, hasStoredPassword: false, remoteControlLocked: true },
    };
    await intervals[1]();
    await new Promise((r) => setTimeout(r, 15));
    expect(byId.get('localPwInput')!.value).toBe('');
    expect(byId.get('localPwInput')!.type).toBe('password');

    // Late in-flight reveal resolves -> dropped cleanly without exposing secret or re-enabling Show.
    resolvePendingReveal?.({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, password: 'SecretGen5Alpha12', generation: 5 }),
    });
    await revealFlow;
    expect(byId.get('localPwInput')!.value).toBe('');
    expect(byId.get('localPwInput')!.type).toBe('password');
    expect(byId.get('localPwCopyBtn')!.hidden).toBe(true);
  });

  it('clears revealed plaintext when web changes, disables, or expires password while preserving manual draft', async () => {
    const makeEl = (tag: string) => {
      const attrs = new Map<string, string>();
      return {
        tagName: tag.toUpperCase(),
        className: '',
        hidden: false,
        disabled: false,
        value: '',
        type: '',
        textContent: '',
        title: '',
        style: {},
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        removeAttribute: (k: string) => attrs.delete(k),
        addEventListener: () => {},
        appendChild: () => {},
        focus: () => {},
        select: () => {},
      } as Record<string, any>;
    };
    const byId = new Map<string, Record<string, any>>();
    for (const id of [
      'nodeId', 'aboutId', 'langSelect', 'viewSetup', 'setupRelayInput', 'setupPrefillNote', 'setupAwaitBanner',
      'setupStepText', 'setupError', 'setupManualForm', 'setupManualToggleBtn', 'setupBrowserBtn', 'setupBindSubmitBtn',
      'statusPill', 'statusText', 'pausedBanner', 'offlineBanner', 'serverBanner', 'serverText', 'allowSwitch',
      'swOn', 'swOff', 'allowHelp', 'navBadge', 'count', 'stopAll', 'deviceName', 'aboutVersion', 'aboutDevice',
      'permsCard', 'topGrid', 'permRows', 'localPwCard', 'localPwPill', 'localPwStatusText', 'localPwPolicy',
      'localPwInput', 'localPwLockedHint', 'localPwErr', 'localPwToggleBtn', 'localPwSetBtn', 'localPwGenBtn',
      'localPwClearBtn', 'localPwCopyBtn', 'daemonCard', 'list', 'trafficTotal', 'trafficHomeTotal', 'trafficError',
      'trafficHistory', 'consentModal', 'consentDialog', 'consentRequester', 'consentModeBadge', 'consentTimer',
      'consentAllowBtn', 'consentDenyBtn', 'modal', 'dialog', 'daemonBindModal', 'daemonBindForm', 'daemonLogsModal',
      'daemonLogsDialog', 'copy', 'resume', 'cancel', 'confirmAction', 'daemonStart', 'daemonStop', 'daemonRestart',
      'daemonAutostartSwitch', 'daemonBindBtn', 'daemonBindCancel', 'daemonBindSubmit', 'daemonLogsBtn',
      'daemonLogsRefresh', 'daemonLogsClose', 'daemonOpenWeb', 'share', 'manage', 'toast',
    ]) {
      const el = makeEl('div');
      if (id === 'localPwPolicy') el.value = 'permanent';
      if (id === 'consentModal' || id === 'modal' || id === 'daemonBindModal' || id === 'daemonLogsModal') el.hidden = true;
      byId.set(id, el);
    }

    let currentState: Record<string, any> = {
      publicNodeId: '1234567890',
      paused: false,
      connections: [],
      localPassword: { enabled: true, policy: 'permanent', generation: 7, hasStoredPassword: true, remoteControlLocked: false },
      pendingConsents: [],
    };
    let activeRevealResp = { ok: true, password: 'ServerSecretGen7', generation: 7 };
    let holdNextReveal = false;
    let resolvePendingReveal: ((val: any) => void) | null = null;
    const clipboardWrites: string[] = [];
    const intervals: Array<() => Promise<void> | void> = [];

    let nowMs = 1_700_000_000_000;
    class DeterministicDate extends Date {
      static override now() {
        return nowMs;
      }
    }

    const sandbox: Record<string, any> = {
      B: {
        publicNodeId: '1234567890',
        manageUrl: 'https://example.test/?m=1',
        shareUrl: 'https://example.test/?s=1',
        csrf: 'c',
        csrfHeader: 'x-aidesk-csrf',
        statePath: '/api/state',
        daemonLogsPath: '/api/daemon/logs',
        actionPath: '/api/action',
        externalPath: '/open-external',
        settingsPath: '/open-settings',
        langKey: 'aidesk-local-lang',
        actions: { PAUSE: 'pause', RESUME: 'resume', STOP_ALL: 'stop_all', DISCONNECT: 'disconnect' },
        daemonActions: { START: 's', STOP: 'st', RESTART: 'r', BIND: 'b', ENABLE_AUTOSTART: 'e', DISABLE_AUTOSTART: 'd' },
        daemonAutostart: { ENABLED: 'enabled', DISABLED: 'disabled', UNAVAILABLE: 'unavailable' },
        daemonConn: { CONNECTED: 'connected', CONNECTING: 'connecting', DISCONNECTED: 'disconnected', UNKNOWN: 'unknown' },
        daemonReason: { NO_ACTIVE_USER: 'no_active_user' },
        daemonSource: { BUNDLE: 'bundle', CLI: 'cli', NONE: 'none' },
        modes: { VIEW: 'view', CONTROL: 'control' },
      },
      document: {
        documentElement: { lang: 'en' },
        body: {},
        activeElement: null,
        getElementById: (id: string) => byId.get(id) ?? null,
        querySelectorAll: () => [],
        createElement: makeEl,
        createElementNS: (_ns: string, tag: string) => makeEl(tag),
        addEventListener: () => {},
        execCommand: () => false,
      },
      window: { location: { reload: () => {} } },
      navigator: {
        language: 'en-US',
        clipboard: {
          writeText: async (txt: string) => { clipboardWrites.push(txt); },
        },
      },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      fetch: async (url: string, init?: { method?: string; body?: string }) => {
        if (url === '/api/state') {
          return { ok: true, status: 200, json: async () => currentState };
        }
        if (url === '/api/action' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body || '{}'));
          if (body.action === 'local_password_reveal') {
            if (holdNextReveal) {
              holdNextReveal = false;
              return new Promise((resolve) => { resolvePendingReveal = resolve; });
            }
            return { ok: true, status: 200, json: async () => activeRevealResp };
          }
        }
        return { ok: false, status: 400, json: async () => ({ ok: false }) };
      },
      setInterval: (fn: () => void) => { intervals.push(fn); return intervals.length; },
      setTimeout: () => 0,
      clearTimeout: () => {},
      Date: DeterministicDate,
      URL,
      Uint32Array,
      Promise,
      Error,
      RegExp,
      Object,
    };

    const fullScript = `${uiLocaleEmbedSource()}\n${localPanelStringsEmbedSource()}\n${LOCAL_PANEL_PAGE_SCRIPT}`;
    runInNewContext(fullScript, sandbox, { timeout: 2_000 });
    await new Promise((r) => setTimeout(r, 20));

    // 1. Reveal password at generation 7 -> input holds plaintext and type='text'.
    await byId.get('localPwToggleBtn')!.onclick();
    await new Promise((r) => setTimeout(r, 15));
    expect(byId.get('localPwInput')!.value).toBe('ServerSecretGen7');
    expect(byId.get('localPwInput')!.type).toBe('text');

    // Web rotates password to generation 8 -> stale plaintext and text type clear immediately!
    currentState = {
      ...currentState,
      localPassword: { enabled: true, policy: '1h', generation: 8, hasStoredPassword: true, remoteControlLocked: false },
    };
    await intervals[1]();
    await new Promise((r) => setTimeout(r, 15));
    expect(byId.get('localPwInput')!.value).toBe('');
    expect(byId.get('localPwInput')!.type).toBe('password');

    // 2. Re-reveal generation 8, then Web disables/expires password at SAME generation -> clears!
    activeRevealResp = { ok: true, password: 'ServerSecretGen8', generation: 8 };
    await byId.get('localPwToggleBtn')!.onclick();
    await new Promise((r) => setTimeout(r, 15));
    expect(byId.get('localPwInput')!.value).toBe('ServerSecretGen8');
    expect(byId.get('localPwInput')!.type).toBe('text');

    currentState = {
      ...currentState,
      localPassword: { enabled: false, generation: 8, hasStoredPassword: false, remoteControlLocked: false },
    };
    await intervals[1]();
    await new Promise((r) => setTimeout(r, 15));
    expect(byId.get('localPwInput')!.value).toBe('');
    expect(byId.get('localPwInput')!.type).toBe('password');

    // 3. Re-enable generation 9, user types a manual draft -> background state change preserves manual draft!
    currentState = {
      ...currentState,
      localPassword: { enabled: true, policy: 'permanent', generation: 9, hasStoredPassword: true, remoteControlLocked: false },
    };
    await intervals[1]();
    await new Promise((r) => setTimeout(r, 15));
    byId.get('localPwInput')!.value = 'UserManualDraft9';
    byId.get('localPwInput')!.oninput();
    currentState = {
      ...currentState,
      localPassword: { enabled: false, generation: 9, hasStoredPassword: false, remoteControlLocked: false },
    };
    await intervals[1]();
    await new Promise((r) => setTimeout(r, 15));
    expect(byId.get('localPwInput')!.value).toBe('UserManualDraft9');

    // 4. In-flight reveal at generation 10 disabled before reply resolves -> late reply dropped cleanly!
    byId.get('localPwInput')!.value = '';
    currentState = {
      ...currentState,
      localPassword: { enabled: true, policy: 'permanent', generation: 10, hasStoredPassword: true, remoteControlLocked: false },
    };
    await intervals[1]();
    await new Promise((r) => setTimeout(r, 15));

    holdNextReveal = true;
    const inflightReveal = byId.get('localPwToggleBtn')!.onclick();
    await new Promise((r) => setTimeout(r, 10));

    currentState = {
      ...currentState,
      localPassword: { enabled: false, generation: 10, hasStoredPassword: false, remoteControlLocked: false },
    };
    await intervals[1]();
    await new Promise((r) => setTimeout(r, 15));

    resolvePendingReveal?.({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, password: 'StaleGen10Secret', generation: 10 }),
    });
    await inflightReveal;
    expect(byId.get('localPwInput')!.value).toBe('');
    expect(byId.get('localPwInput')!.type).toBe('password');

    // 5. Revealed timed password expiring locally clears via tick() without waiting for poll!
    const expMs = nowMs + 100;
    activeRevealResp = { ok: true, password: 'TimedSecretGen11', generation: 11 };
    currentState = {
      ...currentState,
      localPassword: { enabled: true, policy: '1h', expiresAt: expMs, generation: 11, hasStoredPassword: true, remoteControlLocked: false },
    };
    await intervals[1]();
    await new Promise((r) => setTimeout(r, 15));
    await byId.get('localPwToggleBtn')!.onclick();
    await new Promise((r) => setTimeout(r, 15));
    expect(byId.get('localPwInput')!.value).toBe('TimedSecretGen11');
    expect(byId.get('localPwInput')!.type).toBe('text');

    nowMs += 150;
    intervals[0]();
    expect(byId.get('localPwInput')!.value).toBe('');
    expect(byId.get('localPwInput')!.type).toBe('password');
    expect(byId.get('localPwCopyBtn')!.hidden).toBe(true);

    // 6. Copy requested just before expiry whose response resolves AFTER expiresAt <= Date.now()
    //    (even before the next tick() runs) must NOT write the expired password to clipboard.
    clipboardWrites.length = 0;
    const expCopySoon = nowMs + 100;
    currentState = {
      ...currentState,
      localPassword: { enabled: true, policy: '1h', expiresAt: expCopySoon, generation: 12, hasStoredPassword: true, remoteControlLocked: false },
    };
    await intervals[1]();
    await new Promise((r) => setTimeout(r, 15));
    expect(byId.get('localPwCopyBtn')!.hidden).toBe(false);

    holdNextReveal = true;
    const inflightCopy = byId.get('localPwCopyBtn')!.onclick();
    await new Promise((r) => setTimeout(r, 10));
    nowMs += 150;
    // Intentionally resolve BEFORE calling intervals[0]() (tick).
    resolvePendingReveal?.({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, password: 'ExpiredDuringCopy12', generation: 12 }),
    });
    await inflightCopy;
    expect(clipboardWrites).toEqual([]);
  });

  it('uses granted count in permGuideBadge and keeps WKWebView-safe non-clipping flex/grid layout rules', () => {
    expect(LOCAL_PANEL_PAGE_SCRIPT).toContain("badge.textContent = String(grantedCount) + ' / ' + String(presentCount);");
    expect(LOCAL_PANEL_PAGE_CSS).toContain('.app{display:grid;grid-template-columns:84px minmax(0,1fr);grid-template-rows:minmax(0,1fr);height:100%;min-height:0}');
    expect(LOCAL_PANEL_PAGE_CSS).toContain('main{min-width:0;min-height:0;display:flex;flex-direction:column;overflow:hidden}');
    expect(LOCAL_PANEL_PAGE_CSS).toContain('.footer{padding:6px 22px 10px;color:var(--muted);font-size:11px;display:flex;justify-content:space-between;gap:12px;flex:none}');
    expect(LOCAL_PANEL_PAGE_CSS).toContain('.top{display:grid;grid-template-columns:minmax(0,1fr);gap:14px;flex:none;align-items:start}');
    expect(LOCAL_PANEL_PAGE_CSS).toContain('.hero{display:grid;grid-template-columns:minmax(0,1fr);gap:14px 24px;align-items:start;align-content:start}');
    expect(LOCAL_PANEL_PAGE_CSS).toContain('.section{display:flex;flex-direction:column;min-height:150px;flex:1}');
  });
});
