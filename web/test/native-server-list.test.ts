/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const preferenceState = vi.hoisted(() => ({
  store: new Map<string, string>(),
  failGet: false,
}));

vi.mock('@capacitor/preferences', () => ({
  Preferences: {
    get: vi.fn(async ({ key }: { key: string }) => {
      if (preferenceState.failGet) throw new Error('preferences unavailable');
      return { value: preferenceState.store.get(key) ?? null };
    }),
    set: vi.fn(async ({ key, value }: { key: string; value: string }) => {
      preferenceState.store.set(key, value);
    }),
    remove: vi.fn(async ({ key }: { key: string }) => {
      preferenceState.store.delete(key);
    }),
  },
}));

describe('native server URL list', () => {
  beforeEach(() => {
    preferenceState.store.clear();
    preferenceState.failGet = false;
    localStorage.clear();
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true });
  });

  it('reads a normalized cached URL synchronously and safely handles restricted storage', async () => {
    const { getCachedServerUrlSync } = await import('../src/native.js');
    for (const [raw, expected] of [
      [' https://CACHE.example/ ', 'https://cache.example'],
      ['invalid', null], ['', null], ['http://untrusted.example', null],
    ]) {
      localStorage.setItem('deck_server_url', raw!);
      expect(getCachedServerUrlSync()).toBe(expected);
    }
    const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('restricted'); });
    try { expect(getCachedServerUrlSync()).toBeNull(); } finally { read.mockRestore(); }
  });

  it('merges the built-in relay, current server, saved list, and local mirror', async () => {
    const { DEFAULT_SERVER_URL, getServerList } = await import('../src/native.js');
    preferenceState.store.set('deck_server_url', 'https://current.example/');
    preferenceState.store.set('deck_server_list', JSON.stringify([
      DEFAULT_SERVER_URL,
      'https://relay-one.example/',
      'not a url',
    ]));
    localStorage.setItem('deck_server_list', JSON.stringify([
      'https://relay-two.example',
      'https://relay-one.example',
    ]));

    await expect(getServerList()).resolves.toEqual([
      DEFAULT_SERVER_URL,
      'https://current.example',
      'https://relay-one.example',
      'https://relay-two.example',
    ]);
  });

  it('falls back to the local mirror instead of returning an empty picker', async () => {
    const { DEFAULT_SERVER_URL, getServerList } = await import('../src/native.js');
    preferenceState.failGet = true;
    localStorage.setItem('deck_server_url', 'https://active.example');
    localStorage.setItem('deck_server_list', JSON.stringify([
      'https://relay-a.example',
      'https://relay-b.example',
    ]));

    await expect(getServerList()).resolves.toEqual([
      DEFAULT_SERVER_URL,
      'https://active.example',
      'https://relay-a.example',
      'https://relay-b.example',
    ]);
  });

  it('persists selected servers into the picker list and keeps them after clearing the active URL', async () => {
    const { DEFAULT_SERVER_URL, clearServerUrl, getServerList, getServerUrl, setServerUrl } = await import('../src/native.js');

    await setServerUrl('https://new-relay.example/');
    expect(preferenceState.store.get('deck_server_url')).toBe('https://new-relay.example');
    expect(JSON.parse(preferenceState.store.get('deck_server_list') ?? '[]')).toEqual([
      DEFAULT_SERVER_URL,
      'https://new-relay.example',
    ]);
    await expect(getServerUrl()).resolves.toBe('https://new-relay.example');

    await clearServerUrl();
    await expect(getServerUrl()).resolves.toBeNull();
    await expect(getServerList()).resolves.toEqual([
      DEFAULT_SERVER_URL,
      'https://new-relay.example',
    ]);
  });

  it('merges compile-time locale defaults dynamically on matching locale without leaking into persisted deck_server_list', async () => {
    vi.stubGlobal('__LOCALE_DEFAULT_SERVERS__', [
      { url: 'https://cn.example.com', locales: ['zh'], label: 'CN Relay' },
      { url: 'https://tw.example.com', locales: ['zh-tw'], label: 'TW Relay' },
    ]);
    try {
      const { DEFAULT_SERVER_URL, addServerToList, getServerList, isDefaultServerUrl, removeServerFromList } = await import('../src/native.js');

      // Matching Simplified Chinese shows zh rule dynamically without persisting it.
      await expect(getServerList('zh-CN')).resolves.toEqual([
        DEFAULT_SERVER_URL,
        'https://cn.example.com',
      ]);
      expect(JSON.parse(preferenceState.store.get('deck_server_list') ?? '[]')).toEqual([]);
      expect(JSON.parse(localStorage.getItem('deck_server_list') ?? '[]')).toEqual([DEFAULT_SERVER_URL]);

      // Traditional Chinese matches both zh and zh-tw rules.
      await expect(getServerList('zh-TW')).resolves.toEqual([
        DEFAULT_SERVER_URL,
        'https://cn.example.com',
        'https://tw.example.com',
      ]);

      // Active defaults cannot be removed.
      expect(isDefaultServerUrl('https://cn.example.com', 'zh-CN')).toBe(true);
      await removeServerFromList('https://cn.example.com', 'zh-CN');
      await expect(getServerList('zh-CN')).resolves.toEqual([
        DEFAULT_SERVER_URL,
        'https://cn.example.com',
      ]);

      // Switching to English immediately hides unvisited zh-only defaults.
      expect(isDefaultServerUrl('https://cn.example.com', 'en')).toBe(false);
      await expect(getServerList('en')).resolves.toEqual([DEFAULT_SERVER_URL]);

      // Adding another user server while in zh-CN must NOT persist the unvisited zh-only default.
      await addServerToList('https://user.example.com');
      expect(JSON.parse(preferenceState.store.get('deck_server_list') ?? '[]')).toEqual([
        DEFAULT_SERVER_URL,
        'https://user.example.com',
      ]);
      await expect(getServerList('en')).resolves.toEqual([
        DEFAULT_SERVER_URL,
        'https://user.example.com',
      ]);

      // User-added servers remain removable.
      await removeServerFromList('https://user.example.com', 'zh-CN');
      await expect(getServerList('en')).resolves.toEqual([DEFAULT_SERVER_URL]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('recognizes all compiled locale default servers via isBuiltInDefaultServerUrl across locales and normalizes case and trailing slashes', async () => {
    vi.stubGlobal('__LOCALE_DEFAULT_SERVERS__', [
      { url: 'https://cn.example.test', locales: ['zh'], label: 'CN Placeholder' },
    ]);
    try {
      const {
        DEFAULT_SERVER_URL,
        getAllCompiledDefaultServerUrls,
        getServerList,
        isBuiltInDefaultServerUrl,
        isDefaultServerUrl,
        normalizeServerUrl,
      } = await import('../src/native.js');

      expect(getAllCompiledDefaultServerUrls()).toEqual([
        DEFAULT_SERVER_URL,
        'https://cn.example.test',
      ]);
      await expect(getServerList('zh')).resolves.toEqual([
        DEFAULT_SERVER_URL,
        'https://cn.example.test',
      ]);
      await expect(getServerList('en')).resolves.toEqual([DEFAULT_SERVER_URL]);

      expect(normalizeServerUrl('https://CN.EXAMPLE.TEST/')).toBe('https://cn.example.test');
      expect(isBuiltInDefaultServerUrl('https://cn.example.test')).toBe(true);
      expect(isBuiltInDefaultServerUrl('https://CN.EXAMPLE.TEST/')).toBe(true);
      expect(isBuiltInDefaultServerUrl('https://APP.IM.CODES:443/')).toBe(true);
      expect(isBuiltInDefaultServerUrl('https://custom.example.test')).toBe(false);

      expect(isDefaultServerUrl('https://CN.EXAMPLE.TEST/', 'zh-CN')).toBe(true);
      expect(isDefaultServerUrl('https://CN.EXAMPLE.TEST/', 'en')).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('aligns runtime recognition and exemption with all loopback HTTP rules accepted by parseLocaleDefaultServers including IPv6 [::1]', async () => {
    const { parseLocaleDefaultServers } = await import('../../shared/locale-default-servers.js');
    const parsedRules = parseLocaleDefaultServers(JSON.stringify([
      { url: 'http://[::1]:8765/app', locales: ['zh'], label: 'IPv6 Loopback' },
      { url: 'http://127.0.0.1:8766', locales: ['zh'] },
      { url: 'http://localhost:8767/', locales: ['zh'] },
    ]));
    expect(parsedRules.map((r) => r.url)).toEqual([
      'http://[::1]:8765',
      'http://127.0.0.1:8766',
      'http://localhost:8767',
    ]);

    vi.stubGlobal('__LOCALE_DEFAULT_SERVERS__', parsedRules);
    try {
      const {
        DEFAULT_SERVER_URL,
        getAllCompiledDefaultServerUrls,
        getServerList,
        isBuiltInDefaultServerUrl,
        isDefaultServerUrl,
        isValidServerUrl,
        normalizeServerUrl,
      } = await import('../src/native.js');

      expect(isValidServerUrl('http://[::1]:8765/')).toBe(true);
      expect(isValidServerUrl('http://example.test:8765/')).toBe(false);
      expect(normalizeServerUrl('HTTP://[::1]:8765/')).toBe('http://[::1]:8765');

      expect(getAllCompiledDefaultServerUrls()).toEqual([
        DEFAULT_SERVER_URL,
        'http://[::1]:8765',
        'http://127.0.0.1:8766',
        'http://localhost:8767',
      ]);
      expect(isBuiltInDefaultServerUrl('http://[::1]:8765/')).toBe(true);
      expect(isBuiltInDefaultServerUrl('http://127.0.0.1:8766/')).toBe(true);
      expect(isBuiltInDefaultServerUrl('http://localhost:8767/')).toBe(true);
      expect(isDefaultServerUrl('http://[::1]:8765/', 'zh-CN')).toBe(true);
      expect(isDefaultServerUrl('http://[::1]:8765/', 'en')).toBe(false);

      await expect(getServerList('zh-CN')).resolves.toEqual([
        DEFAULT_SERVER_URL,
        'http://[::1]:8765',
        'http://127.0.0.1:8766',
        'http://localhost:8767',
      ]);
      await expect(getServerList('en')).resolves.toEqual([DEFAULT_SERVER_URL]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('strips leading http/https schemes and forces https:// origins via shared server-url helpers', async () => {
    const {
      HTTPS_SERVER_URL_PREFIX,
      buildHttpsServerUrlFromHostInput,
      mergePastedHostInput,
      stripServerUrlSchemePrefix,
    } = await import('../../shared/server-url.js');

    expect(HTTPS_SERVER_URL_PREFIX).toBe('https://');
    expect(stripServerUrlSchemePrefix('https://foo.com')).toBe('foo.com');
    expect(stripServerUrlSchemePrefix('http://foo.com')).toBe('foo.com');
    expect(stripServerUrlSchemePrefix('https://https://foo.com:8443/app')).toBe('foo.com:8443/app');
    expect(stripServerUrlSchemePrefix('  HTTP://  https://foo.com/?next=https://bar.com')).toBe('foo.com/?next=https://bar.com');
    expect(stripServerUrlSchemePrefix('ftp://foo.com')).toBe('ftp://foo.com');
    expect(stripServerUrlSchemePrefix('javascript:alert(1)')).toBe('javascript:alert(1)');

    expect(mergePastedHostInput('', '  https://https://foo.com  ')).toEqual({ value: 'foo.com', caretPosition: 7 });
    expect(mergePastedHostInput('https://', 'http://localhost:3000', 0, 0)).toEqual({
      value: 'localhost:3000',
      caretPosition: 14,
    });
    expect(mergePastedHostInput('a.com', 'https://sub.', 0, 0)).toEqual({
      value: 'sub.a.com',
      caretPosition: 4,
    });

    expect(buildHttpsServerUrlFromHostInput('my.imcodes.cn')).toBe('https://my.imcodes.cn');
    expect(buildHttpsServerUrlFromHostInput('my.host:8443')).toBe('https://my.host:8443');
    expect(buildHttpsServerUrlFromHostInput('http://example.com')).toBe('https://example.com');
    expect(buildHttpsServerUrlFromHostInput('http://localhost:3000')).toBe('https://localhost:3000');
    expect(buildHttpsServerUrlFromHostInput('intranet-host')).toBe('https://intranet-host');
    expect(buildHttpsServerUrlFromHostInput('192.168.1.50:8443')).toBe('https://192.168.1.50:8443');
    expect(buildHttpsServerUrlFromHostInput('[::1]:8443')).toBe('https://[::1]:8443');
    expect(buildHttpsServerUrlFromHostInput('例え.jp:8443/app')).toBe('https://xn--r8jz45g.jp:8443');
    expect(buildHttpsServerUrlFromHostInput('example.com.')).toBe('https://example.com.');
    expect(buildHttpsServerUrlFromHostInput('https://https://example.com:8443/app')).toBe('https://example.com:8443');
    expect(buildHttpsServerUrlFromHostInput('https://my.imcodes.cn/?next=https://other.com')).toBe('https://my.imcodes.cn');

    for (const bad of [
      '',
      'https://',
      'javascript:alert(1)',
      'javascript:123',
      'JavaScript:123',
      'https://http://javascript:123',
      'file:///etc/passwd',
      'file:123',
      'ftp://foo.com',
      'ftp:21',
      'HTTP://FTP:21',
      'https://user:pass@foo.com',
      'https://ftp://foo.com',
      'https://foo..com',
      'https://.example.com',
      '...',
      'foo.com..',
    ]) {
      expect(buildHttpsServerUrlFromHostInput(bad)).toBeNull();
    }
  });
});
