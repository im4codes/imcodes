import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetExternalDeepLinkStateForTests,
  DEFAULT_UNIVERSAL_LINK_HOST,
  EXTERNAL_DEEP_LINK_MAX_PREFILL_LENGTH,
  installExternalDeepLinkListener,
  parseExternalDeepLink,
  type CapacitorAppDeepLinkApi,
  type ExternalDeepLinkIntent,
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

  it('formats validated node, alias, and cloud doc citation parameters and mounts remote desktop with session', () => {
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

    const mountOnly = parseExternalDeepLink(
      'imcodes://open?sessionName=deck_main&openRemoteDesktop=host-1&node=node1&alias=ssh_prod&quoteDocs=cdoc_99',
    );
    expect(mountOnly).toEqual({
      kind: 'session',
      serverId: null,
      sessionName: 'deck_main',
      prefill: '^^(node1) ;;(ssh_prod) [CloudDoc: cdoc_99 | id=cdoc_99]',
      mountRemoteDesktopTargetId: 'host-1',
    });
  });

  it('rejects untrusted hosts, invalid schemes, and leaves reserved native/web routes untouched', () => {
    expect(DEFAULT_UNIVERSAL_LINK_HOST).toBe('app.im.codes');

    // Untrusted HTTPS hosts and downgrade / credential URLs
    expect(parseExternalDeepLink('https://evil.example/open?action=task-mode')).toBeNull();
    expect(parseExternalDeepLink('http://app.im.codes/open?action=task-mode')).toBeNull();
    expect(parseExternalDeepLink('https://user:pass@app.im.codes/open?action=task-mode')).toBeNull();
    expect(parseExternalDeepLink('javascript:alert(1)')).toBeNull();

    // Custom allowed hosts & same-origin web fallback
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

    // Reserved native schemes
    expect(parseExternalDeepLink('imcodes://auth?key=secret')).toBeNull();
    expect(parseExternalDeepLink('imcodes:///auth?key=secret')).toBeNull();
    expect(parseExternalDeepLink('imcodes://password-setup?token=1')).toBeNull();
    expect(parseExternalDeepLink('imcodes://share-inbox')).toBeNull();
    expect(parseExternalDeepLink('imcodes://pro-voice?serverId=s1')).toBeNull();
    expect(parseExternalDeepLink('imcodes://pro-session?label=foo')).toBeNull();

    // Reserved or unrelated web paths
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

  it('delivers App.getLaunchUrl once across remounts, deduplicates immediate startup appUrlOpen, and supports warm resume', async () => {
    const intents: ExternalDeepLinkIntent[] = [];
    const removeSpy = vi.fn();
    const listeners: Array<(event: { url?: string | null }) => void> = [];

    const fakeApp: CapacitorAppDeepLinkApi = {
      getLaunchUrl: vi.fn(async () => ({ url: 'https://app.im.codes/open?action=remote-desktop&target=1234567890' })),
      addListener: vi.fn(async (_event, listener) => {
        listeners.push(listener);
        return { remove: removeSpy };
      }),
    };

    const cleanup1 = installExternalDeepLinkListener({
      isNative: true,
      loadCapacitorApp: async () => fakeApp,
      onIntent: (intent) => intents.push(intent),
    });

    await vi.waitFor(() => {
      expect(intents).toEqual([{ kind: 'remote_desktop', targetId: '1234567890' }]);
      expect(listeners).toHaveLength(1);
    });

    // Duplicate appUrlOpen for the exact launch URL within startup window is suppressed
    listeners[0]!({ url: 'https://app.im.codes/open?action=remote-desktop&target=1234567890' });
    expect(intents).toHaveLength(1);

    // StrictMode remount cleans up the first listener and does not replay getLaunchUrl
    cleanup1();
    expect(removeSpy).toHaveBeenCalledTimes(1);
    listeners[0]!({ url: 'imcodes://open?action=task-mode' });
    expect(intents).toHaveLength(1);

    const cleanup2 = installExternalDeepLinkListener({
      isNative: true,
      loadCapacitorApp: async () => fakeApp,
      onIntent: (intent) => intents.push(intent),
    });

    await vi.waitFor(() => {
      expect(listeners).toHaveLength(2);
    });
    expect(intents).toHaveLength(1);

    // Warm resume opens a new deep link cleanly via the second active listener
    listeners[1]!({ url: 'imcodes://open?action=task-mode' });
    expect(intents).toEqual([
      { kind: 'remote_desktop', targetId: '1234567890' },
      { kind: 'task_mode' },
    ]);

    cleanup2();
    expect(removeSpy).toHaveBeenCalledTimes(2);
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
});
