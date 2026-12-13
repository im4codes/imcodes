import { describe, expect, it } from 'vitest';
import {
  REMOTE_DESKTOP_LOCAL_DEVICE_NAME_MAX_CHARS,
  REMOTE_DESKTOP_LOCAL_PERMISSION_STATE,
  sanitizeRemoteDesktopLocalExtras,
} from '../../shared/remote-desktop-local-management.js';
import {
  buildLocalPanelExtras,
  createPendingSetupLocalExtrasProvider,
} from '../../src/node/local-panel-extras.js';

const base = { remoteDesktopEnabled: false, screenRecordingRequired: false, inputAvailable: false, hostName: 'work-mac.local' };

describe('buildLocalPanelExtras', () => {
  it('sends the host name on every platform and no permissions off macOS', () => {
    for (const platform of ['win32', 'linux'] as const) {
      expect(buildLocalPanelExtras({ ...base, platform })).toEqual({ deviceName: 'work-mac.local' });
    }
  });

  it('on macOS reports Screen Recording, Accessibility, Full Disk Access, and optional daemon node FDA accurately', () => {
    // Working remote desktop: capture and input are there.
    expect(buildLocalPanelExtras({ ...base, platform: 'darwin', remoteDesktopEnabled: true, inputAvailable: true }).permissions)
      .toEqual({ screenRecording: 'granted', accessibility: 'granted', fullDiskAccess: 'unknown' });
    // Remote desktop capture works without input adapter -> Accessibility is denied (VIEW profile).
    expect(buildLocalPanelExtras({ ...base, platform: 'darwin', remoteDesktopEnabled: true, inputAvailable: false }).permissions)
      .toEqual({ screenRecording: 'granted', accessibility: 'denied', fullDiskAccess: 'unknown' });
    // Direct readiness booleans from --imcodes-readiness-v1 take precedence (including denied screenRecording + denied accessibility).
    expect(buildLocalPanelExtras({
      ...base,
      platform: 'darwin',
      screenRecordingRequired: true,
      macosPermissionReadiness: { screenRecording: false, accessibility: false },
      fullDiskAccess: 'denied',
      daemonFullDiskAccess: 'denied',
    })).toEqual({
      deviceName: 'work-mac.local',
      permissions: { screenRecording: 'denied', accessibility: 'denied', fullDiskAccess: 'denied' },
      daemonFullDiskAccess: 'denied',
    });
    // Granted all three.
    expect(buildLocalPanelExtras({
      ...base,
      platform: 'darwin',
      macosPermissionReadiness: { screenRecording: true, accessibility: true },
      fullDiskAccess: 'granted',
    }).permissions).toEqual({ screenRecording: 'granted', accessibility: 'granted', fullDiskAccess: 'granted' });
    // Nothing known yet (worker not started): stays unknown for legacy callers (undefined).
    expect(buildLocalPanelExtras({ ...base, platform: 'darwin' }).permissions)
      .toEqual({ screenRecording: 'unknown', accessibility: 'unknown', fullDiskAccess: 'unknown' });
    // Explicit null from a failed/untrusted production worker probe must stay unknown even if remoteDesktopEnabled/inputAvailable are set.
    expect(buildLocalPanelExtras({
      ...base,
      platform: 'darwin',
      remoteDesktopEnabled: true,
      screenRecordingRequired: true,
      inputAvailable: false,
      macosPermissionReadiness: null,
      fullDiskAccess: 'denied',
    }).permissions).toEqual({ screenRecording: 'unknown', accessibility: 'unknown', fullDiskAccess: 'denied' });
  });

  it('survives an empty host name', () => {
    expect(buildLocalPanelExtras({ ...base, platform: 'linux', hostName: '   ' })).toEqual({});
  });
});

describe('sanitizeRemoteDesktopLocalExtras', () => {
  it('keeps well formed values', () => {
    expect(sanitizeRemoteDesktopLocalExtras({
      deviceName: ' My Mac ',
      permissions: { screenRecording: 'granted', accessibility: 'denied', fullDiskAccess: 'unknown' },
      daemonFullDiskAccess: 'denied',
    })).toEqual({
      deviceName: 'My Mac',
      permissions: { screenRecording: 'granted', accessibility: 'denied', fullDiskAccess: 'unknown' },
      daemonFullDiskAccess: 'denied',
    });
  });
  it('drops anything malformed instead of passing it on', () => {
    expect(sanitizeRemoteDesktopLocalExtras(null)).toEqual({});
    expect(sanitizeRemoteDesktopLocalExtras('x')).toEqual({});
    expect(sanitizeRemoteDesktopLocalExtras([])).toEqual({});
    expect(sanitizeRemoteDesktopLocalExtras({ deviceName: 5, permissions: 'granted' })).toEqual({});
    expect(sanitizeRemoteDesktopLocalExtras({ permissions: { screenRecording: 'maybe', camera: 'granted', accessibility: 'granted' } }))
      .toEqual({ permissions: { accessibility: 'granted' } });
    expect(sanitizeRemoteDesktopLocalExtras({ permissions: {} })).toEqual({});
  });
  it('turns control characters into spaces and bounds the host name', () => {
    expect(sanitizeRemoteDesktopLocalExtras({ deviceName: 'a\nb\u0000c\u007fd' }).deviceName).toBe('a b c d');
    const long = sanitizeRemoteDesktopLocalExtras({ deviceName: 'x'.repeat(1000) }).deviceName!;
    expect(long).toHaveLength(REMOTE_DESKTOP_LOCAL_DEVICE_NAME_MAX_CHARS);
    expect(sanitizeRemoteDesktopLocalExtras({ deviceName: '\n\t ' })).toEqual({});
  });
  it('keeps markup as plain text for the page to show with textContent', () => {
    expect(sanitizeRemoteDesktopLocalExtras({ deviceName: '<img src=x onerror=alert(1)>' }).deviceName).toBe('<img src=x onerror=alert(1)>');
  });
});

describe('the server-connection line of the panel', () => {
  it('keeps a well-formed host[:port] with a known reason', () => {
    expect(sanitizeRemoteDesktopLocalExtras({ serverConnection: { target: 'deck.example.com', reason: 'tcp_timeout' } }))
      .toEqual({ serverConnection: { target: 'deck.example.com', reason: 'tcp_timeout' } });
    expect(sanitizeRemoteDesktopLocalExtras({ serverConnection: { target: 'im-proxy.example.com:8443', reason: 'dns' } }).serverConnection)
      .toEqual({ target: 'im-proxy.example.com:8443', reason: 'dns' });
  });

  it.each([
    [{ target: 'https://im.example/path?token=1', reason: 'dns' }],
    [{ target: 'im.example', reason: 'because I said so' }],
    [{ target: '<script>alert(1)</script>', reason: 'dns' }],
    [{ target: 'a'.repeat(300), reason: 'dns' }],
    [{ target: 'im.example:99999999', reason: 'dns' }],
    [['im.example', 'dns']], ['im.example'], [null],
  ])('drops %j', (value) => {
    expect(sanitizeRemoteDesktopLocalExtras({ serverConnection: value })).toEqual({});
  });
});

describe('createPendingSetupLocalExtrasProvider', () => {
  it('serves unknown initially during pending_setup, refreshes live permission & daemon FDA states, and stops after dispose', async () => {
    let now = 1_000;
    let workerCalls = 0;
    let appFda: 'unknown' | 'denied' | 'granted' = REMOTE_DESKTOP_LOCAL_PERMISSION_STATE.DENIED;
    let daemonFda: 'unknown' | 'denied' | 'granted' = REMOTE_DESKTOP_LOCAL_PERMISSION_STATE.DENIED;
    let workerPerms: { screenRecording: boolean; accessibility: boolean } | null = null;

    const provider = createPendingSetupLocalExtrasProvider({
      platform: 'darwin',
      now: () => now,
      hostName: 'fresh-mac.local',
      readAppFullDiskAccess: async () => appFda,
      readDaemonFullDiskAccess: async () => daemonFda,
      readWorkerPermissions: async () => {
        workerCalls += 1;
        return workerPerms;
      },
    });

    // Synchronous read before initial refresh settles stays unknown.
    expect(provider.extras()).toEqual({
      deviceName: 'fresh-mac.local',
      permissions: { screenRecording: 'unknown', accessibility: 'unknown', fullDiskAccess: 'unknown' },
      daemonFullDiskAccess: 'unknown',
    });

    const refreshed = await provider.refresh();
    expect(refreshed).toEqual({
      deviceName: 'fresh-mac.local',
      permissions: { screenRecording: 'unknown', accessibility: 'unknown', fullDiskAccess: 'denied' },
      daemonFullDiskAccess: 'denied',
    });

    // Advance past 4s missing TTL with worker readiness now available.
    now += 5_000;
    workerPerms = { screenRecording: false, accessibility: true };
    appFda = REMOTE_DESKTOP_LOCAL_PERMISSION_STATE.GRANTED;
    daemonFda = REMOTE_DESKTOP_LOCAL_PERMISSION_STATE.GRANTED;
    provider.extras();
    await new Promise((r) => setTimeout(r, 10));
    expect(provider.extras()).toEqual({
      deviceName: 'fresh-mac.local',
      permissions: { screenRecording: 'denied', accessibility: 'granted', fullDiskAccess: 'granted' },
      daemonFullDiskAccess: 'granted',
    });
    const callsBeforeDispose = workerCalls;

    provider.dispose();
    now += 60_000;
    provider.extras();
    await new Promise((r) => setTimeout(r, 10));
    expect(workerCalls).toBe(callsBeforeDispose);
  });
});
