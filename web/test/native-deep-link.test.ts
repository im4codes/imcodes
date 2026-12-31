import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildMobileAssistantSessionDeepLink } from '@shared/mobile-assistant.js';
import {
  __resetExternalDeepLinkStateForTests,
  clearPendingWebDeepLink,
  DEFAULT_UNIVERSAL_LINK_HOST,
  EXTERNAL_DEEP_LINK_MAX_PREFILL_LENGTH,
  installExternalDeepLinkListener,
  isExternalDeepLinkRouteCandidate,
  markExternalLaunchSuperseded,
  parseExternalDeepLink,
  peekPendingWebDeepLink,
  PENDING_EXTERNAL_DEEP_LINK_MAX_AGE_MS,
  PENDING_EXTERNAL_DEEP_LINK_STORAGE_KEY,
  persistPendingWebDeepLink,
  resolveExternalDeepLinkApiOrigin,
  type CapacitorAppDeepLinkApi,
  type ExternalDeepLinkIntent,
  type PcAppDeepLinkApi,
} from '../src/native-deep-link.js';

describe('parseExternalDeepLink', () => {
  it('parses Universal Links and imcodes:// URLs for Remote Desktop targets and wall', () => {
    expect(parseExternalDeepLink('https://app.im.codes/open?action=remote-desktop&target=1234567890')).toEqual({
      kind: 'remote_desktop',
      targetId: '1234567890',
    });
    expect(parseExternalDeepLink('https://app.im.codes/open?action=remote-desktop&machine=m3')).toEqual({
      kind: 'remote_desktop',
      targetId: 'm3',
    });
    expect(parseExternalDeepLink('https://app.im.codes/open?action=remote_desktop&serverId=srv-1')).toEqual({
      kind: 'remote_desktop',
      targetId: 'srv-1',
    });
    expect(parseExternalDeepLink('https://app.im.codes/open?action=rd&nodeId=9876543210')).toEqual({
      kind: 'remote_desktop',
      targetId: '9876543210',
    });
    expect(parseExternalDeepLink('https://app.im.codes/open/remote-desktop/1234567890')).toEqual({
      kind: 'remote_desktop',
      targetId: '1234567890',
    });
    expect(parseExternalDeepLink('https://app.im.codes/remote-desktop/app/?machine=m4')).toEqual({
      kind: 'remote_desktop',
      targetId: 'm4',
    });
    expect(parseExternalDeepLink('https://app.im.codes/remote-desktop/app/m5')).toEqual({
      kind: 'remote_desktop',
      targetId: 'm5',
    });
    expect(parseExternalDeepLink('imcodes://remote-desktop/1234567890')).toEqual({
      kind: 'remote_desktop',
      targetId: '1234567890',
    });
    expect(parseExternalDeepLink('imcodes://remote-desktop?target=win-box')).toEqual({
      kind: 'remote_desktop',
      targetId: 'win-box',
    });
    expect(parseExternalDeepLink('https://app.im.codes/open?remoteDesktop=m6')).toEqual({
      kind: 'remote_desktop',
      targetId: 'm6',
    });

    expect(parseExternalDeepLink('https://app.im.codes/open?action=remote-desktop-wall')).toEqual({
      kind: 'remote_desktop_wall',
    });
    expect(parseExternalDeepLink('https://app.im.codes/open?action=remote-desktop')).toEqual({
      kind: 'remote_desktop_wall',
    });
    expect(parseExternalDeepLink('https://app.im.codes/remote-desktop/app/')).toEqual({
      kind: 'remote_desktop_wall',
    });
    expect(parseExternalDeepLink('imcodes://remote-desktop-wall')).toEqual({
      kind: 'remote_desktop_wall',
    });
  });

  it('round-trips buildMobileAssistantSessionDeepLink including Chinese, spaces, and special chars', () => {
    const cases = [
      { serverId: 'srv-1', sessionName: 'deck_proj_brain' },
      { serverId: 'srv 北京/1', sessionName: '会话 A+B&C' },
      { serverId: 's-9?a=1#b', sessionName: 'deck_special/sub' },
      { serverId: 'srv-pct', sessionName: '%2e' },
      { serverId: 'srv-pct2', sessionName: '%2e%2e' },
      { serverId: 'srv-max', sessionName: 'x'.repeat(256) },
    ];
    for (const c of cases) {
      const url = buildMobileAssistantSessionDeepLink(c);
      expect(url).toBeTruthy();
      expect(parseExternalDeepLink(url!)).toEqual({
        kind: 'session',
        serverId: c.serverId,
        sessionName: c.sessionName,
        prefill: null,
        mountRemoteDesktopTargetId: null,
      });
    }
    expect(buildMobileAssistantSessionDeepLink({ serverId: 'srv-1', sessionName: 'x'.repeat(257) })).toBeNull();
    expect(buildMobileAssistantSessionDeepLink({ serverId: 's'.repeat(257), sessionName: 'deck_a' })).toBeNull();
    expect(buildMobileAssistantSessionDeepLink({ serverId: 'srv-1', sessionName: '.' })).toBeNull();
    expect(buildMobileAssistantSessionDeepLink({ serverId: 'srv-1', sessionName: '..' })).toBeNull();
    expect(buildMobileAssistantSessionDeepLink({ serverId: ' srv-1', sessionName: 'deck_a' })).toBeNull();
    expect(buildMobileAssistantSessionDeepLink({ serverId: 'srv-1', sessionName: 'deck_a ' })).toBeNull();
    expect(buildMobileAssistantSessionDeepLink({ serverId: 'srv-1', sessionName: 'bad\ud800' })).toBeNull();
  });

  it('parses session navigation, quick-input prefill aliases, task mode, voice, and cloud doc routes', () => {
    expect(
      parseExternalDeepLink(
        'https://app.im.codes/open?action=session&serverId=srv-9&session=deck_proj_brain&prefill=check%20logs',
      ),
    ).toEqual({
      kind: 'session',
      serverId: 'srv-9',
      sessionName: 'deck_proj_brain',
      prefill: 'check logs',
      mountRemoteDesktopTargetId: null,
    });

    expect(parseExternalDeepLink('imcodes://session/deck_sub_1?server=srv-2&text=git%20status')).toEqual({
      kind: 'session',
      serverId: 'srv-2',
      sessionName: 'deck_sub_1',
      prefill: 'git status',
      mountRemoteDesktopTargetId: null,
    });

    expect(parseExternalDeepLink('imcodes://input?q=hello')).toEqual({
      kind: 'session',
      serverId: null,
      sessionName: null,
      prefill: 'hello',
      mountRemoteDesktopTargetId: null,
    });

    expect(parseExternalDeepLink('https://app.im.codes/open?prefill=quick%20note')).toEqual({
      kind: 'session',
      serverId: null,
      sessionName: null,
      prefill: 'quick note',
      mountRemoteDesktopTargetId: null,
    });

    expect(parseExternalDeepLink('https://app.im.codes/open?action=task-mode')).toEqual({
      kind: 'task_mode',
    });
    expect(parseExternalDeepLink('imcodes://task-mode')).toEqual({
      kind: 'task_mode',
    });

    expect(parseExternalDeepLink('https://app.im.codes/open?action=voice&serverId=srv-1&session=deck_a')).toEqual({
      kind: 'voice',
      serverId: 'srv-1',
      sessionName: 'deck_a',
    });
    expect(parseExternalDeepLink('imcodes://voice')).toEqual({
      kind: 'voice',
      serverId: null,
      sessionName: null,
    });

    expect(parseExternalDeepLink('https://app.im.codes/open?action=cloud-doc&docId=cdoc_abc123')).toEqual({
      kind: 'cloud_doc',
      docId: 'cdoc_abc123',
    });
    expect(parseExternalDeepLink('imcodes://cloud-doc/cdoc_xyz789')).toEqual({
      kind: 'cloud_doc',
      docId: 'cdoc_xyz789',
    });
    expect(parseExternalDeepLink('https://app.im.codes/open?action=cloud-doc')).toBeNull();
  });

  it('formats validated node, alias, and cloud doc citation parameters and supports all combined RD mount + session forms', () => {
    const parsed = parseExternalDeepLink(
      'https://app.im.codes/open?action=session&serverId=srv-1&session=deck_proj_brain&quoteNode=1234567890&nodes=node_b,bad%20id,1234567890&quoteAlias=prod.env&aliases=bad:alias,db_pass,prod.env&quoteDoc=cdoc_abc123&cloudDoc=bad|id,cdoc_def456&prefill=run%20diagnostics&mountRemoteDesktop=1234567890',
    );
    expect(parsed).toEqual({
      kind: 'session',
      serverId: 'srv-1',
      sessionName: 'deck_proj_brain',
      prefill: '^^(1234567890) ^^(node_b) ;;(prod.env) ;;(db_pass) [CloudDoc: cdoc_abc123 | id=cdoc_abc123] [CloudDoc: cdoc_def456 | id=cdoc_def456] run diagnostics',
      mountRemoteDesktopTargetId: '1234567890',
    });

    expect(
      parseExternalDeepLink(
        'imcodes://open?sessionName=deck_main&openRemoteDesktop=host-1&node=node1&alias=ssh_prod&quoteDocs=cdoc_99',
      ),
    ).toEqual({
      kind: 'session',
      serverId: null,
      sessionName: 'deck_main',
      prefill: '^^(node1) ;;(ssh_prod) [CloudDoc: cdoc_99 | id=cdoc_99]',
      mountRemoteDesktopTargetId: 'host-1',
    });

    expect(
      parseExternalDeepLink(
        'https://app.im.codes/open?action=session&session=deck_main&remoteDesktop=host-2&prefill=inspect',
      ),
    ).toEqual({
      kind: 'session',
      serverId: null,
      sessionName: 'deck_main',
      prefill: 'inspect',
      mountRemoteDesktopTargetId: 'host-2',
    });

    expect(
      parseExternalDeepLink(
        'https://app.im.codes/open?action=remote-desktop&target=rd_box&serverId=srv-2&session=deck_beta&prefill=check',
      ),
    ).toEqual({
      kind: 'session',
      serverId: 'srv-2',
      sessionName: 'deck_beta',
      prefill: 'check',
      mountRemoteDesktopTargetId: 'rd_box',
    });

    expect(
      parseExternalDeepLink(
        'https://app.im.codes/remote-desktop/app/?machine=rd_mac&sessionName=deck_gamma&quoteNode=1234567890',
      ),
    ).toEqual({
      kind: 'session',
      serverId: null,
      sessionName: 'deck_gamma',
      prefill: '^^(1234567890)',
      mountRemoteDesktopTargetId: 'rd_mac',
    });
  });

  it('rejects untrusted hosts, invalid schemes, and leaves reserved native/web routes untouched', () => {
    expect(DEFAULT_UNIVERSAL_LINK_HOST).toBe('app.im.codes');

    expect(parseExternalDeepLink('https://evil.example/open?action=task-mode')).toBeNull();
    expect(parseExternalDeepLink('http://app.im.codes/open?action=task-mode')).toBeNull();
    expect(parseExternalDeepLink('https://user:pass@app.im.codes/open?action=task-mode')).toBeNull();
    expect(parseExternalDeepLink('javascript:alert(1)')).toBeNull();

    expect(
      parseExternalDeepLink('https://my.selfhost.dev/open?action=task-mode', {
        allowedHosts: ['https://my.selfhost.dev'],
      }),
    ).toEqual({ kind: 'task_mode' });
    expect(
      parseExternalDeepLink('http://localhost:5173/open?action=task-mode', {
        currentOrigin: 'http://localhost:5173',
      }),
    ).toEqual({ kind: 'task_mode' });

    expect(parseExternalDeepLink('imcodes://auth?key=secret')).toBeNull();
    expect(parseExternalDeepLink('imcodes:///auth?key=secret')).toBeNull();
    expect(parseExternalDeepLink('imcodes://password-setup?token=1')).toBeNull();
    expect(parseExternalDeepLink('imcodes://share-inbox')).toBeNull();
    expect(parseExternalDeepLink('imcodes://pro-voice?serverId=s1')).toBeNull();
    expect(parseExternalDeepLink('imcodes://pro-session?label=foo')).toBeNull();

    expect(parseExternalDeepLink('https://app.im.codes/remote-desktop/access?token=abc')).toBeNull();
    expect(parseExternalDeepLink('https://app.im.codes/doc-share/doc123')).toBeNull();
    expect(parseExternalDeepLink('https://app.im.codes/api/health')).toBeNull();
    expect(parseExternalDeepLink('https://app.im.codes/')).toBeNull();
    expect(parseExternalDeepLink('https://app.im.codes/open')).toBeNull();
    expect(parseExternalDeepLink('https://app.im.codes/open?action=unknown')).toBeNull();
  });

  it('strips dangerous control characters and bounds oversized prefill strings cleanly', () => {
    const oversized = 'A'.repeat(EXTERNAL_DEEP_LINK_MAX_PREFILL_LENGTH + 500);
    const parsed = parseExternalDeepLink(
      `https://app.im.codes/open?action=session&session=s1&prefill=${encodeURIComponent(`\x00\x1bhello\nworld\x03${oversized}`)}`,
    );
    expect(parsed?.kind).toBe('session');
    if (parsed?.kind === 'session') {
      expect(parsed.prefill?.startsWith('hello\nworld')).toBe(true);
      expect(parsed.prefill?.includes('\x00')).toBe(false);
      expect(parsed.prefill?.includes('\x1b')).toBe(false);
      expect(parsed.prefill?.includes('\x03')).toBe(false);
      expect(parsed.prefill?.length).toBe(EXTERNAL_DEEP_LINK_MAX_PREFILL_LENGTH);
    }

    expect(
      parseExternalDeepLink(`https://app.im.codes/open?action=session&prefill=${encodeURIComponent('   \x03  ')}`),
    ).toBeNull();
  });
});

describe('installExternalDeepLinkListener', () => {
  beforeEach(() => {
    __resetExternalDeepLinkStateForTests();
  });

  it('never replays lastURL on listener remount after warm appUrlOpen, while allowing repeated user taps', async () => {
    const rawDeliveries: Array<{ url: string; source: string }> = [];
    const removeSpy = vi.fn();
    const listeners: Array<(event: { url?: string | null }) => void> = [];
    let capacitorLastUrl: string | null = 'https://app.im.codes/open?action=remote-desktop&target=1234567890';

    const fakeApp: CapacitorAppDeepLinkApi = {
      getLaunchUrl: vi.fn(async () => (capacitorLastUrl ? { url: capacitorLastUrl } : null)),
      addListener: vi.fn(async (_event, listener) => {
        listeners.push(listener);
        return { remove: removeSpy };
      }),
    };

    const cleanup1 = installExternalDeepLinkListener({
      isNative: true,
      loadCapacitorApp: async () => fakeApp,
      onRawUrl: (url, source) => rawDeliveries.push({ url, source }),
    });

    await vi.waitFor(() => {
      expect(rawDeliveries).toEqual([
        { url: 'https://app.im.codes/open?action=remote-desktop&target=1234567890', source: 'launch' },
      ]);
      expect(listeners).toHaveLength(1);
    });
    expect(fakeApp.getLaunchUrl).toHaveBeenCalledTimes(1);

    // Warm open updates iOS ApplicationDelegateProxy.lastURL and fires appUrlOpen twice for two user taps
    capacitorLastUrl = 'imcodes://open?action=task-mode';
    listeners[0]!({ url: capacitorLastUrl });
    listeners[0]!({ url: capacitorLastUrl });
    expect(rawDeliveries).toEqual([
      { url: 'https://app.im.codes/open?action=remote-desktop&target=1234567890', source: 'launch' },
      { url: 'imcodes://open?action=task-mode', source: 'open' },
      { url: 'imcodes://open?action=task-mode', source: 'open' },
    ]);

    // Remount does not re-read getLaunchUrl() (even though capacitorLastUrl is now warm link)
    cleanup1();
    const cleanup2 = installExternalDeepLinkListener({
      isNative: true,
      loadCapacitorApp: async () => fakeApp,
      onRawUrl: (url, source) => rawDeliveries.push({ url, source }),
    });
    await vi.waitFor(() => {
      expect(listeners).toHaveLength(2);
    });
    expect(fakeApp.getLaunchUrl).toHaveBeenCalledTimes(1);
    expect(rawDeliveries).toHaveLength(3);

    // Warm resume continues working on the new listener
    listeners[1]!({ url: 'https://custom.selfhost.dev/open?action=cloud-doc&docId=d1' });
    expect(rawDeliveries).toHaveLength(4);
    expect(rawDeliveries[3]).toEqual({
      url: 'https://custom.selfhost.dev/open?action=cloud-doc&docId=d1',
      source: 'open',
    });

    cleanup2();
    expect(removeSpy).toHaveBeenCalledTimes(2);
  });

  it('delivers StrictMode launch URL if disposed before async getLaunchUrl resolves', async () => {
    const rawDeliveries: string[] = [];
    let resolveLaunch!: (val: { url: string }) => void;
    const launchPromise = new Promise<{ url: string }>((resolve) => {
      resolveLaunch = resolve;
    });
    const fakeApp: CapacitorAppDeepLinkApi = {
      getLaunchUrl: vi.fn(() => launchPromise),
      addListener: vi.fn(async () => ({ remove: vi.fn() })),
    };

    const cleanup1 = installExternalDeepLinkListener({
      isNative: true,
      loadCapacitorApp: async () => fakeApp,
      onRawUrl: (url) => rawDeliveries.push(url),
    });
    await vi.waitFor(() => expect(fakeApp.getLaunchUrl).toHaveBeenCalledTimes(1));
    cleanup1();

    resolveLaunch({ url: 'https://custom.selfhost.dev/open?action=task-mode' });
    await Promise.resolve();
    await Promise.resolve();
    expect(rawDeliveries).toEqual([]);

    const cleanup2 = installExternalDeepLinkListener({
      isNative: true,
      loadCapacitorApp: async () => fakeApp,
      onRawUrl: (url) => rawDeliveries.push(url),
    });
    await vi.waitFor(() => {
      expect(rawDeliveries).toEqual(['https://custom.selfhost.dev/open?action=task-mode']);
    });
    expect(fakeApp.getLaunchUrl).toHaveBeenCalledTimes(1);
    cleanup2();
  });

  it('does not throw or stall when @capacitor/app is missing or getLaunchUrl rejects', async () => {
    const intents: ExternalDeepLinkIntent[] = [];
    const cleanupMissing = installExternalDeepLinkListener({
      isNative: true,
      loadCapacitorApp: async () => null,
      onIntent: (intent) => intents.push(intent),
    });

    const cleanupReject = installExternalDeepLinkListener({
      isNative: true,
      loadCapacitorApp: async () => ({
        getLaunchUrl: async () => {
          throw new Error('native bridge unavailable');
        },
        addListener: async () => {
          throw new Error('listener unavailable');
        },
      }),
      onIntent: (intent) => intents.push(intent),
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(intents).toEqual([]);
    cleanupMissing();
    cleanupReject();
  });

  it('handles web /open?... fallback once and strips query while ignoring / and /remote-desktop/app', () => {
    const intents: ExternalDeepLinkIntent[] = [];
    const handled = vi.fn();

    const cleanupWeb = installExternalDeepLinkListener({
      isNative: false,
      currentOrigin: 'https://app.im.codes',
      currentHref: 'https://app.im.codes/open?action=cloud-doc&docId=cdoc_123',
      onIntent: (intent) => intents.push(intent),
      onHandledWebHref: handled,
    });
    expect(intents).toEqual([{ kind: 'cloud_doc', docId: 'cdoc_123' }]);
    expect(handled).toHaveBeenCalledTimes(1);
    cleanupWeb();

    const cleanupRoot = installExternalDeepLinkListener({
      isNative: false,
      currentOrigin: 'https://app.im.codes',
      currentHref: 'https://app.im.codes/remote-desktop/app/?machine=m1',
      onIntent: (intent) => intents.push(intent),
      onHandledWebHref: handled,
    });
    expect(intents).toHaveLength(1);
    expect(handled).toHaveBeenCalledTimes(1);
    cleanupRoot();
  });

  it('persists, validates same-origin/TTL, and clears pending web deep-link handoff cleanly', () => {
    const originalUrl = window.location.href;
    const expectedUrl = `${window.location.origin}/open?action=task-mode`;
    persistPendingWebDeepLink('https://evil.example/open?action=task-mode');
    expect(sessionStorage.getItem(PENDING_EXTERNAL_DEEP_LINK_STORAGE_KEY)).toBeNull();

    persistPendingWebDeepLink(expectedUrl, null, null, 1_700_000_000_000);
    expect(peekPendingWebDeepLink(1_700_000_000_100)?.rawUrl).toBe(expectedUrl);

    // Re-binding identity preserves the original savedAt timestamp
    persistPendingWebDeepLink(expectedUrl, 'user-a', window.location.origin, 1_700_000_000_000);
    expect(peekPendingWebDeepLink(1_700_000_000_100)).toEqual({
      rawUrl: expectedUrl,
      savedAt: 1_700_000_000_000,
      boundUserId: 'user-a',
      boundBaseUrl: window.location.origin,
    });

    const stored = JSON.parse(sessionStorage.getItem(PENDING_EXTERNAL_DEEP_LINK_STORAGE_KEY)!) as {
      rawUrl: string;
      savedAt: number;
    };
    expect(
      peekPendingWebDeepLink(stored.savedAt + PENDING_EXTERNAL_DEEP_LINK_MAX_AGE_MS + 1),
    ).toBeNull();
    expect(sessionStorage.getItem(PENDING_EXTERNAL_DEEP_LINK_STORAGE_KEY)).toBeNull();

    persistPendingWebDeepLink(expectedUrl, 'u1', window.location.origin);
    clearPendingWebDeepLink();
    expect(peekPendingWebDeepLink()).toBeNull();
    expect(originalUrl).toBeTruthy();
  });

  it('hands off launch URL to a newly mounted subscriber when mount 1 disposes before getLaunchUrl resolves', async () => {
    const deliveries1: string[] = [];
    const deliveries2: string[] = [];
    let resolveLaunch!: (val: { url: string }) => void;
    const launchPromise = new Promise<{ url: string }>((resolve) => {
      resolveLaunch = resolve;
    });
    const fakeApp: CapacitorAppDeepLinkApi = {
      getLaunchUrl: vi.fn(() => launchPromise),
      addListener: vi.fn(async () => ({ remove: vi.fn() })),
    };

    const cleanup1 = installExternalDeepLinkListener({
      isNative: true,
      loadCapacitorApp: async () => fakeApp,
      onRawUrl: (url) => {
        deliveries1.push(url);
        return true;
      },
    });
    await vi.waitFor(() => expect(fakeApp.getLaunchUrl).toHaveBeenCalledTimes(1));

    // Mount 1 unmounts AND Mount 2 subscribes BEFORE getLaunchUrl resolves
    cleanup1();
    const cleanup2 = installExternalDeepLinkListener({
      isNative: true,
      loadCapacitorApp: async () => fakeApp,
      onRawUrl: (url) => {
        deliveries2.push(url);
        return true;
      },
    });

    resolveLaunch({ url: 'https://app.im.codes/open?action=task-mode' });
    await vi.waitFor(() => {
      expect(deliveries2).toEqual(['https://app.im.codes/open?action=task-mode']);
    });
    expect(deliveries1).toEqual([]);
    cleanup2();

    // Subsequent remount must NOT re-read or replay launch URL
    const deliveries3: string[] = [];
    const cleanup3 = installExternalDeepLinkListener({
      isNative: true,
      loadCapacitorApp: async () => fakeApp,
      onRawUrl: (url) => {
        deliveries3.push(url);
        return true;
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(fakeApp.getLaunchUrl).toHaveBeenCalledTimes(1);
    expect(deliveries3).toEqual([]);
    cleanup3();
  });

  it('supersedes stale in-flight launch URL on warm external appUrlOpen, but ignores reserved routes', async () => {
    const deliveries: Array<{ url: string; source: string }> = [];
    const listeners: Array<(event: { url?: string | null }) => void> = [];
    let resolveLaunch!: (val: { url: string }) => void;
    const launchPromise = new Promise<{ url: string }>((resolve) => {
      resolveLaunch = resolve;
    });
    const fakeApp: CapacitorAppDeepLinkApi = {
      getLaunchUrl: vi.fn(() => launchPromise),
      addListener: vi.fn(async (_event, listener) => {
        listeners.push(listener);
        return { remove: vi.fn() };
      }),
    };

    const cleanup = installExternalDeepLinkListener({
      isNative: true,
      loadCapacitorApp: async () => fakeApp,
      onRawUrl: (url, source) => {
        deliveries.push({ url, source });
        return !url.startsWith('imcodes://auth');
      },
    });
    await vi.waitFor(() => expect(listeners).toHaveLength(1));

    // Reserved auth callback while getLaunchUrl is in flight must NOT suppress launch URL
    listeners[0]!({ url: 'imcodes://auth?key=secret' });
    expect(deliveries).toEqual([]);

    // Active warm external deep link supersedes the older in-flight launch URL
    listeners[0]!({ url: 'imcodes://open?action=cloud-doc&docId=warm-doc' });
    resolveLaunch({ url: 'https://app.im.codes/open?action=task-mode' });
    await Promise.resolve();
    await Promise.resolve();
    expect(deliveries).toEqual([
      { url: 'imcodes://open?action=cloud-doc&docId=warm-doc', source: 'open' },
    ]);
    cleanup();
  });

  it('does not invoke onHandledWebHref when onRawUrl rejects an invalid /open href', () => {
    const handled = vi.fn();
    const rawCalls: string[] = [];
    const cleanup = installExternalDeepLinkListener({
      isNative: false,
      currentOrigin: 'https://app.im.codes',
      currentHref: 'https://app.im.codes/open?action=unknown',
      onRawUrl: (url) => {
        rawCalls.push(url);
        return false;
      },
      onHandledWebHref: handled,
    });
    expect(rawCalls).toEqual(['https://app.im.codes/open?action=unknown']);
    expect(handled).not.toHaveBeenCalled();
    cleanup();
  });

  it('does not suppress in-flight or stashed launch URL when onRawUrl returns deferred', async () => {
    const deliveries: Array<{ url: string; source: string }> = [];
    const listeners: Array<(event: { url?: string | null }) => void> = [];
    let resolveLaunch!: (val: { url: string }) => void;
    const launchPromise = new Promise<{ url: string }>((resolve) => {
      resolveLaunch = resolve;
    });
    const fakeApp: CapacitorAppDeepLinkApi = {
      getLaunchUrl: vi.fn(() => launchPromise),
      addListener: vi.fn(async (_event, listener) => {
        listeners.push(listener);
        return { remove: vi.fn() };
      }),
    };

    const cleanup1 = installExternalDeepLinkListener({
      isNative: true,
      loadCapacitorApp: async () => fakeApp,
      onRawUrl: (url, source) => {
        deliveries.push({ url, source });
        return source === 'open' ? 'deferred' : true;
      },
    });
    await vi.waitFor(() => expect(listeners).toHaveLength(1));

    // Deferred candidate arrives while getLaunchUrl is still in flight; dispose before launch settles
    listeners[0]!({ url: 'https://evil.example/open?action=remote-desktop-wall' });
    cleanup1();

    // Launch resolves during the StrictMode unmount gap -> must still be stashed (not suppressed!)
    resolveLaunch({ url: 'https://app.im.codes/open?action=task-mode' });
    await Promise.resolve();
    await Promise.resolve();

    const cleanup2 = installExternalDeepLinkListener({
      isNative: true,
      loadCapacitorApp: async () => fakeApp,
      onRawUrl: (url, source) => {
        deliveries.push({ url, source });
        return true;
      },
    });
    await vi.waitFor(() => {
      expect(deliveries).toEqual([
        { url: 'https://evil.example/open?action=remote-desktop-wall', source: 'open' },
        { url: 'https://app.im.codes/open?action=task-mode', source: 'launch' },
      ]);
    });
    cleanup2();
  });

  it('drops late-resolving getLaunchUrl after markExternalLaunchSuperseded() while keeping subsequent warm appUrlOpen working', async () => {
    const deliveries: Array<{ url: string; source: string }> = [];
    const listeners: Array<(event: { url?: string | null }) => void> = [];
    let resolveLaunch!: (val: { url: string }) => void;
    const launchPromise = new Promise<{ url: string }>((resolve) => {
      resolveLaunch = resolve;
    });
    const fakeApp: CapacitorAppDeepLinkApi = {
      getLaunchUrl: vi.fn(() => launchPromise),
      addListener: vi.fn(async (_event, listener) => {
        listeners.push(listener);
        return { remove: vi.fn() };
      }),
    };

    const cleanup = installExternalDeepLinkListener({
      isNative: true,
      loadCapacitorApp: async () => fakeApp,
      onRawUrl: (url, source) => {
        deliveries.push({ url, source });
        return source === 'open' ? 'deferred' : true;
      },
    });
    await vi.waitFor(() => expect(listeners).toHaveLength(1));

    // Deferred custom-host warm event arrives and later gets confirmed/committed by App before launch resolves
    listeners[0]!({ url: 'https://custom.selfhost.dev/open?action=remote-desktop-wall' });
    markExternalLaunchSuperseded();

    // Late cold launch resolves afterwards -> must NOT deliver
    resolveLaunch({ url: 'https://app.im.codes/open?action=task-mode' });
    await Promise.resolve();
    await Promise.resolve();
    expect(deliveries).toEqual([
      { url: 'https://custom.selfhost.dev/open?action=remote-desktop-wall', source: 'open' },
    ]);

    // Subsequent warm user click still works normally
    listeners[0]!({ url: 'imcodes://open?action=cloud-doc&docId=next' });
    expect(deliveries).toEqual([
      { url: 'https://custom.selfhost.dev/open?action=remote-desktop-wall', source: 'open' },
      { url: 'imcodes://open?action=cloud-doc&docId=next', source: 'open' },
    ]);
    cleanup();
  });

  it('rejects reserved pro-task custom-scheme host', () => {
    expect(parseExternalDeepLink('imcodes://pro-task?id=tsk_1')).toBeNull();
    expect(parseExternalDeepLink('imcodes:///pro-task?id=tsk_1')).toBeNull();
  });

  it('integrates Electron PC App imcodesPcDeepLink bridge for single-shot launch consume, warm subscribe, cleanup, and superseding stale launch', async () => {
    const deliveries: Array<{ url: string; source: string }> = [];
    const subscribers = new Set<(rawUrl: string) => void>();
    const unsubscribeSpy = vi.fn();

    const fakeBridge: PcAppDeepLinkApi = {
      consumeLaunchUrl: vi.fn(async () => 'imcodes://open?session=deck_pc_1&prefill=hello%20pc'),
      subscribe: vi.fn((listener) => {
        subscribers.add(listener);
        return () => {
          unsubscribeSpy();
          subscribers.delete(listener);
        };
      }),
    };

    const g = globalThis as Record<string, unknown>;
    const prevBridge = g.imcodesPcDeepLink;
    const prevRoot = g.__IMCODES_PC_APP__;
    g.imcodesPcDeepLink = fakeBridge;
    g.__IMCODES_PC_APP__ = { deepLink: fakeBridge };

    try {
      const cleanup1 = installExternalDeepLinkListener({
        isNative: false,
        onRawUrl: (url, source) => deliveries.push({ url, source }),
      });

      await vi.waitFor(() => {
        expect(deliveries).toEqual([
          { url: 'imcodes://open?session=deck_pc_1&prefill=hello%20pc', source: 'launch' },
        ]);
      });
      expect(fakeBridge.consumeLaunchUrl).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(subscribers.size).toBe(1));

      // Warm events can repeat without dedupe blocking.
      for (const listener of subscribers) {
        listener('imcodes://open?action=remote-desktop&target=node-42');
      }
      expect(deliveries).toEqual([
        { url: 'imcodes://open?session=deck_pc_1&prefill=hello%20pc', source: 'launch' },
        { url: 'imcodes://open?action=remote-desktop&target=node-42', source: 'open' },
      ]);

      // Remount does not re-consume launch URL, only re-subscribes warm opens.
      cleanup1();
      expect(unsubscribeSpy).toHaveBeenCalledTimes(1);

      const cleanup2 = installExternalDeepLinkListener({
        isNative: false,
        onRawUrl: (url, source) => deliveries.push({ url, source }),
      });
      expect(fakeBridge.consumeLaunchUrl).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(subscribers.size).toBe(1));

      for (const listener of subscribers) {
        listener('imcodes://open?action=cloud-doc&docId=cdoc_7');
      }
      expect(deliveries).toHaveLength(3);
      expect(deliveries[2]).toEqual({
        url: 'imcodes://open?action=cloud-doc&docId=cdoc_7',
        source: 'open',
      });
      cleanup2();
      expect(unsubscribeSpy).toHaveBeenCalledTimes(2);
    } finally {
      if (prevBridge === undefined) delete g.imcodesPcDeepLink;
      else g.imcodesPcDeepLink = prevBridge;
      if (prevRoot === undefined) delete g.__IMCODES_PC_APP__;
      else g.__IMCODES_PC_APP__ = prevRoot;
    }
  });

  it('drops late PC App consumeLaunchUrl when a warm subscribe event already committed', async () => {
    const deliveries: Array<{ url: string; source: string }> = [];
    const subscribers = new Set<(rawUrl: string) => void>();
    let resolveLaunch!: (val: string | null) => void;
    const launchPromise = new Promise<string | null>((resolve) => {
      resolveLaunch = resolve;
    });

    const fakeBridge: PcAppDeepLinkApi = {
      consumeLaunchUrl: vi.fn(() => launchPromise),
      subscribe: vi.fn((listener) => {
        subscribers.add(listener);
        return () => subscribers.delete(listener);
      }),
    };

    const cleanup = installExternalDeepLinkListener({
      isNative: false,
      loadPcAppDeepLink: () => fakeBridge,
      onRawUrl: (url, source) => deliveries.push({ url, source }),
    });

    await vi.waitFor(() => expect(subscribers.size).toBe(1));
    for (const listener of subscribers) {
      listener('imcodes://open?action=task-mode');
    }

    resolveLaunch('imcodes://open?action=voice');
    await Promise.resolve();
    await Promise.resolve();

    expect(deliveries).toEqual([
      { url: 'imcodes://open?action=task-mode', source: 'open' },
    ]);
    cleanup();
  });

  it('delivers PC App deep link queued after consumeLaunchUrl via setReady-triggered subscribe flush on remount', async () => {
    const deliveries: Array<{ url: string; source: string }> = [];
    let pending: string | null = null;
    let consumed = false;
    const subscribers = new Set<(rawUrl: string) => void>();

    const fakeBridge: PcAppDeepLinkApi = {
      consumeLaunchUrl: vi.fn(async () => {
        consumed = true;
        const url = pending;
        pending = null;
        return url;
      }),
      subscribe: vi.fn((listener) => {
        subscribers.add(listener);
        if (consumed && pending) {
          const url = pending;
          pending = null;
          queueMicrotask(() => {
            if (subscribers.has(listener)) listener(url);
          });
        }
        return () => subscribers.delete(listener);
      }),
    };

    const cleanup1 = installExternalDeepLinkListener({
      isNative: false,
      loadPcAppDeepLink: () => fakeBridge,
      onRawUrl: (url, source) => deliveries.push({ url, source }),
    });
    await vi.waitFor(() => expect(fakeBridge.consumeLaunchUrl).toHaveBeenCalledTimes(1));

    // Unmount (e.g., StrictMode/navigation): new link arrives while unsubscribed after consumeLaunchUrl already ran.
    cleanup1();
    pending = 'imcodes://open?session=after-consume-gap';

    // Remount only calls subscribe (nativeLaunchCheckStarted prevents calling consumeLaunchUrl again);
    // setReady-style subscribe flush delivers the queued link cleanly.
    const cleanup2 = installExternalDeepLinkListener({
      isNative: false,
      loadPcAppDeepLink: () => fakeBridge,
      onRawUrl: (url, source) => deliveries.push({ url, source }),
    });
    await vi.waitFor(() => {
      expect(deliveries).toEqual([
        { url: 'imcodes://open?session=after-consume-gap', source: 'open' },
      ]);
    });
    expect(fakeBridge.consumeLaunchUrl).toHaveBeenCalledTimes(1);
    cleanup2();
  });

  it('skips ack when PC App listener already disposed before remove completes so remount still receives the link', async () => {
    const deliveries: Array<{ url: string; source: string }> = [];
    const ackSpy = vi.fn();
    let activeListener: ((rawUrl: string) => void) | null = null;
    let unackedUrl: string | null = 'imcodes://open?session=disposed-gap';
    let delayedRemove = false;

    const fakeBridge: PcAppDeepLinkApi = {
      consumeLaunchUrl: vi.fn(async () => null),
      ack: vi.fn((rawUrl) => {
        ackSpy(rawUrl);
        if (unackedUrl === rawUrl) unackedUrl = null;
      }),
      subscribe: vi.fn((listener) => {
        activeListener = listener;
        if (unackedUrl) {
          const url = unackedUrl;
          queueMicrotask(() => activeListener?.(url));
        }
        return () => {
          if (!delayedRemove && activeListener === listener) {
            activeListener = null;
          }
        };
      }),
    };

    // Start mount 1, let initial subscribe run with consumeLaunchUrl already done cleanly on next scenario:
    unackedUrl = null;
    const cleanup1 = installExternalDeepLinkListener({
      isNative: false,
      loadPcAppDeepLink: () => fakeBridge,
      onRawUrl: (url, source) => deliveries.push({ url, source }),
    });
    await vi.waitFor(() => expect(activeListener).not.toBeNull());
    const mount1Listener = activeListener!;

    // Simulate cleanup() firing synchronously while IPC remove is delayed, then event arrives on stale listener:
    delayedRemove = true;
    cleanup1();
    unackedUrl = 'imcodes://open?session=disposed-gap';
    mount1Listener(unackedUrl);
    expect(deliveries).toEqual([]);
    expect(ackSpy).not.toHaveBeenCalled();
    expect(unackedUrl).toBe('imcodes://open?session=disposed-gap');

    // Mount 2 subscribes, receives unacked link, and calls ack once accepted:
    delayedRemove = false;
    const cleanup2 = installExternalDeepLinkListener({
      isNative: false,
      loadPcAppDeepLink: () => fakeBridge,
      onRawUrl: (url, source) => deliveries.push({ url, source }),
    });
    await vi.waitFor(() => {
      expect(deliveries).toEqual([
        { url: 'imcodes://open?session=disposed-gap', source: 'open' },
      ]);
      expect(ackSpy).toHaveBeenCalledWith('imcodes://open?session=disposed-gap');
    });
    expect(unackedUrl).toBeNull();
    cleanup2();
  });

  it('parses and persists /qr-auth and imcodes://qr-auth deep links strictly while rejecting untrusted origins', () => {
    const sid = '0123456789abcdef0123456789abcdef';
    const sec = 'AbCdEfGhIjKlMnOpQrStUvWx';

    expect(parseExternalDeepLink(`imcodes://qr-auth?s=${sid}&t=${sec}`)).toEqual({
      kind: 'qr_auth',
      sessionId: sid,
      qrSecret: sec,
    });
    expect(parseExternalDeepLink(`https://app.im.codes/qr-auth?s=${sid}&t=${sec}`)).toEqual({
      kind: 'qr_auth',
      sessionId: sid,
      qrSecret: sec,
    });
    expect(parseExternalDeepLink(`https://evil.example/qr-auth?s=${sid}&t=${sec}`, {
      allowedHosts: ['selfhost.example'],
      currentOrigin: 'https://selfhost.example',
    })).toBeNull();
    expect(parseExternalDeepLink(`https://selfhost.example/qr-auth?s=${sid}&t=${sec}`, {
      allowedHosts: ['selfhost.example'],
      currentOrigin: 'https://selfhost.example',
    })).toEqual({
      kind: 'qr_auth',
      sessionId: sid,
      qrSecret: sec,
    });

    // When configured server apiOrigin differs from default app.im.codes, default Universal Link QR must be rejected
    // while imcodes:// and generic Universal Links (/open) keep their existing rules.
    expect(parseExternalDeepLink(`https://app.im.codes/qr-auth?s=${sid}&t=${sec}`, {
      allowedHosts: ['app.im.codes', 'selfhost.example'],
      currentOrigin: 'https://selfhost.example',
      apiOrigin: 'https://selfhost.example',
    })).toBeNull();
    expect(parseExternalDeepLink(`https://selfhost.example:8443/qr-auth?s=${sid}&t=${sec}`, {
      apiOrigin: 'https://selfhost.example',
    })).toBeNull();
    expect(parseExternalDeepLink(`http://selfhost.example/qr-auth?s=${sid}&t=${sec}`, {
      apiOrigin: 'https://selfhost.example',
    })).toBeNull();
    expect(parseExternalDeepLink(`https://selfhost.example/qr-auth?s=${sid}&t=${sec}`, {
      allowedHosts: ['selfhost.example'],
      currentOrigin: null,
      apiOrigin: 'https://selfhost.example',
    })).toEqual({
      kind: 'qr_auth',
      sessionId: sid,
      qrSecret: sec,
    });
    // Configured HTTP origin (e.g. Capacitor native pointing at LAN HTTP daemon) is accepted while mismatched hosts fail.
    expect(parseExternalDeepLink(`http://192.168.1.50:3000/qr-auth?s=${sid}&t=${sec}`, {
      allowedHosts: ['http://192.168.1.50:3000'],
      currentOrigin: null,
      apiOrigin: 'http://192.168.1.50:3000',
    })).toEqual({
      kind: 'qr_auth',
      sessionId: sid,
      qrSecret: sec,
    });
    expect(parseExternalDeepLink(`https://app.im.codes/qr-auth?s=${sid}&t=${sec}`, {
      allowedHosts: ['http://192.168.1.50:3000'],
      currentOrigin: null,
      apiOrigin: 'http://192.168.1.50:3000',
    })).toBeNull();
    expect(parseExternalDeepLink(`imcodes://qr-auth?s=${sid}&t=${sec}`, {
      apiOrigin: 'http://192.168.1.50:3000',
    })).toEqual({
      kind: 'qr_auth',
      sessionId: sid,
      qrSecret: sec,
    });
    expect(parseExternalDeepLink('https://app.im.codes/open?action=task-mode', {
      allowedHosts: ['http://192.168.1.50:3000'],
      currentOrigin: null,
      apiOrigin: 'http://192.168.1.50:3000',
    })).toEqual({
      kind: 'task_mode',
    });
    expect(isExternalDeepLinkRouteCandidate(`http://192.168.1.50:3000/qr-auth?s=${sid}&t=${sec}`)).toBe(true);
    expect(resolveExternalDeepLinkApiOrigin('http://192.168.1.50:3000/api', null)).toBe('http://192.168.1.50:3000');
    expect(resolveExternalDeepLinkApiOrigin(null, 'https://app.im.codes')).toBe('https://app.im.codes');
    expect(resolveExternalDeepLinkApiOrigin(null, 'null')).toBeNull();

    const expectedQrUrl = `${window.location.origin}/qr-auth?s=${sid}&t=${sec}`;
    persistPendingWebDeepLink(expectedQrUrl);
    expect(peekPendingWebDeepLink()?.rawUrl).toBe(expectedQrUrl);
    clearPendingWebDeepLink();
    expect(peekPendingWebDeepLink()).toBeNull();
  });
});
