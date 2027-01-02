/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, cleanup, render, fireEvent, screen, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mockListMiniApps = vi.fn();
const mockGetMiniApp = vi.fn();
const mockStartMiniApp = vi.fn();
const mockStopMiniApp = vi.fn();
const mockRestartMiniApp = vi.fn();
const mockUninstallMiniApp = vi.fn();
const mockDownloadMiniAppBackup = vi.fn();
const mockCanUseNativeFileShare = vi.fn(() => false);
const mockShareBlobOrDownload = vi.fn();
let mockCurrentUserId = 'user-1';
const mockAuthListeners = new Set<() => void>();

function switchMockAccount(nextUserId: string) {
  mockCurrentUserId = nextUserId;
  for (const listener of [...mockAuthListeners]) {
    listener();
  }
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      if (!params) return key;
      let out = key;
      for (const [k, v] of Object.entries(params)) {
        out = `${out}:${k}=${String(v)}`;
      }
      return out;
    },
    i18n: { language: 'en' },
  }),
}));

vi.mock('../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api.js')>();
  return {
    ...actual,
    getExpectedUserId: () => mockCurrentUserId,
    subscribeAuthIdentityChange: (cb: () => void) => {
      mockAuthListeners.add(cb);
      return () => { mockAuthListeners.delete(cb); };
    },
  };
});

vi.mock('../src/api/mini-apps.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api/mini-apps.js')>();
  return {
    ...actual,
    listMiniApps: (...args: unknown[]) => mockListMiniApps(...args),
    getMiniApp: (...args: unknown[]) => mockGetMiniApp(...args),
    startMiniApp: (...args: unknown[]) => mockStartMiniApp(...args),
    stopMiniApp: (...args: unknown[]) => mockStopMiniApp(...args),
    restartMiniApp: (...args: unknown[]) => mockRestartMiniApp(...args),
    uninstallMiniApp: (...args: unknown[]) => mockUninstallMiniApp(...args),
    downloadMiniAppBackup: (...args: unknown[]) => mockDownloadMiniAppBackup(...args),
  };
});

vi.mock('../src/browser-download.js', () => ({
  canUseNativeFileShare: () => mockCanUseNativeFileShare(),
  shareBlobOrDownload: (...args: unknown[]) => mockShareBlobOrDownload(...args),
}));

import type { LocalPreviewBookmark } from '@shared/local-preview-bookmarks.js';
import { MINI_APPS_MANIFEST_VERSION, type MiniAppRecord, type MiniAppState } from '@shared/mini-apps.js';
import { ApiError } from '../src/api.js';
import { miniAppPortKey, miniAppRecordKey } from '../src/api/mini-apps.js';
import { useMiniApps } from '../src/hooks/useMiniApps.js';
import { LocalPreviewBookmarksView } from '../src/components/LocalPreviewBookmarksView.js';
import {
  MiniAppManageDrawer,
  formatMiniAppUptime,
} from '../src/components/mini-apps/MiniAppManageDrawer.js';

function makeRecord(id: string, name: string, port: number, state: MiniAppState, storage: string | null = 'sqlite'): MiniAppRecord {
  return {
    manifest: {
      manifestVersion: MINI_APPS_MANIFEST_VERSION,
      id,
      name,
      version: '1.2.3',
      description: 'Test mini-app',
      entry: 'server.mjs',
      port,
      healthPath: '/api/health',
      schemaPath: '/api/schema',
      autoStart: true,
      env: {},
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    },
    runtime: {
      id,
      state,
      pid: state === 'stopped' ? null : 2345,
      port,
      url: `http://127.0.0.1:${port}`,
      startedAt: state === 'stopped' ? null : Date.now() - 125_000,
      lastHealthyAt: state === 'healthy' ? Date.now() : null,
      lastExitCode: state === 'crash_loop_backoff' ? 1 : null,
      lastExitSignal: null,
      lastError: state === 'crash_loop_backoff' ? 'EADDRINUSE' : null,
      restartCountInWindow: state === 'crash_loop_backoff' ? 5 : 0,
      nextRetryAt: null,
      crashLogTail: state === 'crash_loop_backoff' ? ['Fatal: port in use'] : [],
      storage,
    },
  };
}

function makeBookmark(id: string, title: string, port: number, managedAppId?: string, serverId = 'srv-1'): LocalPreviewBookmark {
  return {
    id,
    title,
    serverId,
    port,
    path: '/',
    pinned: false,
    createdAt: 1,
    updatedAt: 1,
    ...(managedAppId ? { managedAppId } : {}),
  };
}

const dummyT = (key: string, params?: Record<string, unknown>) => {
  if (!params) return key;
  let out = key;
  for (const [k, v] of Object.entries(params)) out = `${out}:${k}=${String(v)}`;
  return out;
};

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  mockCanUseNativeFileShare.mockReturnValue(false);
  vi.useRealTimers();
  mockCurrentUserId = 'user-1';
  mockAuthListeners.clear();
  Object.defineProperty(navigator, 'share', { value: undefined, configurable: true });
});

describe('mini-apps UI components', () => {
  it('keeps unmanaged bookmarks unchanged and suppresses false green dots when offline, unsupported, or unknown', () => {
    const recHealthy = makeRecord('notes', 'Notes', 18401, 'healthy');
    const recStarting = makeRecord('dash', 'Dash', 18402, 'starting');
    const recStopped = makeRecord('old', 'Old', 18403, 'stopped');
    const recCrash = makeRecord('broken', 'Broken', 18404, 'crash_loop_backoff');
    const recPortFallback = makeRecord('fallback', 'Fallback', 18405, 'unhealthy');

    const onManage = vi.fn();
    const bookmarks = [
      makeBookmark('bm-unmanaged', 'Vite Dev', 5173),
      makeBookmark('bm-healthy', 'Notes', 18401, 'notes'),
      makeBookmark('bm-starting', 'Dash', 18402, 'dash'),
      makeBookmark('bm-stopped', 'Old', 18403, 'old'),
      makeBookmark('bm-crash', 'Broken', 18404, 'broken'),
      makeBookmark('bm-port', 'Fallback', 18405),
      makeBookmark('bm-unknown', 'Pending', 18406, 'pending-app'),
      makeBookmark('bm-offline-stale', 'StaleHost', 18407, 'stale-app', 'srv-off'),
    ];

    render(
      <LocalPreviewBookmarksView
        bookmarks={bookmarks}
        servers={[
          { id: 'srv-1', name: 'Local Mac', online: true },
          { id: 'srv-off', name: 'Off Host', online: false },
        ]}
        currentServerId="srv-1"
        filter="all"
        loading={false}
        saving={false}
        error={null}
        onLaunch={() => {}}
        onEdit={() => {}}
        onTogglePin={() => {}}
        onDelete={() => {}}
        miniAppsByKey={{
          [miniAppRecordKey('srv-1', 'notes')]: recHealthy,
          [miniAppRecordKey('srv-1', 'dash')]: recStarting,
          [miniAppRecordKey('srv-1', 'old')]: recStopped,
          [miniAppRecordKey('srv-1', 'broken')]: recCrash,
          [miniAppRecordKey('srv-off', 'stale-app')]: makeRecord('stale-app', 'StaleHost', 18407, 'healthy'),
        }}
        miniAppsByPortKey={{
          [miniAppPortKey('srv-1', 18405)]: recPortFallback,
        }}
        miniAppServerStatusById={{
          'srv-1': 'ok',
          'srv-off': 'offline',
        }}
        onManageMiniApp={onManage}
      />,
    );

    const unmanagedCard = screen.getByTestId('lpb-card-bm-unmanaged');
    expect(unmanagedCard.querySelector('[data-testid="ma-status-badge"]')).toBeNull();
    expect(unmanagedCard.querySelector('[data-testid="lpb-manage-bm-unmanaged"]')).toBeNull();

    expect(screen.getByTestId('lpb-card-bm-healthy').querySelector('[data-state="healthy"]')).not.toBeNull();
    expect(screen.getByTestId('lpb-card-bm-starting').querySelector('[data-state="starting"]')).not.toBeNull();
    expect(screen.getByTestId('lpb-card-bm-stopped').querySelector('[data-state="stopped"]')).not.toBeNull();
    expect(screen.getByTestId('lpb-card-bm-crash').querySelector('[data-state="crash_loop_backoff"]')).not.toBeNull();
    expect(screen.getByTestId('lpb-card-bm-port').querySelector('[data-state="unhealthy"]')).not.toBeNull();

    // Missing managed record stays 'unknown', NEVER server green dot.
    expect(screen.getByTestId('lpb-card-bm-unknown').querySelector('[data-state="unknown"]')).not.toBeNull();
    // Offline server with stale cached healthy record shows ONLY 'offline', NEVER green Running or duplicate Offline badge.
    const staleCard = screen.getByTestId('lpb-card-bm-offline-stale');
    expect(staleCard.querySelector('[data-state="offline"]')).not.toBeNull();
    expect(staleCard.querySelector('[data-state="healthy"]')).toBeNull();
    expect(staleCard.querySelectorAll('.lpb-badge.is-offline')).toHaveLength(0);

    fireEvent.click(screen.getByTestId('lpb-manage-bm-port'));
    expect(onManage).toHaveBeenCalledWith(bookmarks[5], 'fallback', recPortFallback);
  });

  it('fences late list replies after stop/uninstall and scopes polling strictly to visible bookmarks', async () => {
    let resolveList!: (recs: MiniAppRecord[]) => void;
    mockListMiniApps
      .mockImplementationOnce(() => new Promise((res) => { resolveList = res; }))
      .mockResolvedValue([]);
    mockStopMiniApp.mockResolvedValue({ ...makeRecord('notes', 'Notes', 18401, 'stopped').runtime });

    let latestHook!: ReturnType<typeof useMiniApps>;
    function Probe({ bookmarks, servers }: { bookmarks: LocalPreviewBookmark[]; servers: Array<{ id: string; name: string; online: boolean }> }) {
      latestHook = useMiniApps({ bookmarks, servers, enabled: true });
      return <div data-testid="status">{latestHook.serverStatusById['srv-1'] ?? 'none'}</div>;
    }

    const { rerender } = render(
      <Probe
        bookmarks={[
          makeBookmark('bm-1', 'Notes', 18401, 'notes', 'srv-1'),
          makeBookmark('bm-hidden', 'Vite', 5173, undefined, 'srv-2'),
        ]}
        servers={[
          { id: 'srv-1', name: 'S1', online: true },
          { id: 'srv-2', name: 'S2', online: true },
        ]}
      />,
    );

    // Only srv-1 (managed) is polled; srv-2 (unmanaged port 5173) is NOT polled.
    expect(mockListMiniApps).toHaveBeenCalledTimes(1);
    expect(mockListMiniApps).toHaveBeenCalledWith('srv-1', expect.any(AbortSignal));

    // Seed initial healthy record, then issue a stop while an earlier list call is still pending.
    await act(async () => {
      resolveList([makeRecord('notes', 'Notes', 18401, 'healthy')]);
    });
    expect(latestHook.appsByKey[miniAppRecordKey('srv-1', 'notes')]?.runtime.state).toBe('healthy');

    // Simulate a late list reply colliding with stop.
    let resolveLate!: (recs: MiniAppRecord[]) => void;
    mockListMiniApps.mockImplementationOnce(() => new Promise((res) => { resolveLate = res; }));
    act(() => {
      void latestHook.refresh('srv-1');
    });
    await act(async () => {
      await latestHook.stop('srv-1', 'notes');
    });
    await act(async () => {
      resolveLate([makeRecord('notes', 'Notes', 18401, 'healthy')]);
    });
    // Late healthy list reply MUST NOT overwrite stopped state.
    expect(latestHook.appsByKey[miniAppRecordKey('srv-1', 'notes')]?.runtime.state).toBe('stopped');

    // Switching server offline clears live ok status immediately.
    rerender(
      <Probe
        bookmarks={[makeBookmark('bm-1', 'Notes', 18401, 'notes', 'srv-1')]}
        servers={[{ id: 'srv-1', name: 'S1', online: false }]}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('offline'));

    // Recovering with error -> ok transitions cleanly.
    mockListMiniApps.mockRejectedValueOnce(new ApiError(503, 'daemon_offline'));
    rerender(
      <Probe
        bookmarks={[makeBookmark('bm-1', 'Notes', 18401, 'notes', 'srv-1')]}
        servers={[{ id: 'srv-1', name: 'S1', online: true }]}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('offline'));
  });

  it('handles native share, Web Share fresh-gesture staging, cancel, and browser download fallback accurately', async () => {
    const fakeBlob = new Blob(['gz'], { type: 'application/gzip' });
    mockDownloadMiniAppBackup.mockResolvedValue({ blob: fakeBlob, filename: 'app-backup.tar.gz', sizeBytes: 2 });

    let hook!: ReturnType<typeof useMiniApps>;
    function HookHost() {
      hook = useMiniApps({ bookmarks: [], servers: [], enabled: false });
      return null;
    }
    render(<HookHost />);

    // 1. Desktop fallback -> 'downloaded'
    mockCanUseNativeFileShare.mockReturnValue(false);
    mockShareBlobOrDownload.mockResolvedValueOnce('downloaded');
    const r1 = await hook.exportBackup('srv-1', 'app');
    expect(r1.status).toBe('downloaded');

    // 2. Android native share -> 'shared' directly
    mockCanUseNativeFileShare.mockReturnValue(true);
    mockShareBlobOrDownload.mockResolvedValueOnce('shared');
    const r2 = await hook.exportBackup('srv-1', 'app');
    expect(r2.status).toBe('shared');

    // 3. Android native share cancelled (AbortError) -> 'cancelled'
    const abortErr = Object.assign(new Error('User cancelled'), { name: 'AbortError' });
    mockShareBlobOrDownload.mockRejectedValueOnce(abortErr);
    const r3 = await hook.exportBackup('srv-1', 'app');
    expect(r3.status).toBe('cancelled');

    // 4. Web Share (iOS WKWebView / Safari) -> returns 'ready' with blob for fresh gesture
    mockCanUseNativeFileShare.mockReturnValue(false);
    Object.defineProperty(navigator, 'share', { value: vi.fn(), configurable: true });
    const r4 = await hook.exportBackup('srv-1', 'app');
    expect(r4.status).toBe('ready');
    if (r4.status === 'ready') {
      expect(r4.blob).toBe(fakeBlob);
    }
  });

  it('fences drawer target switch so slow uninstall/backup from app A never updates or closes app B', async () => {
    let resolveUninstallA!: (ok: boolean) => void;
    const onClose = vi.fn();
    const recA = makeRecord('app-a', 'App A', 18401, 'healthy', 'sqlite');
    const recB = makeRecord('app-b', 'App B', 18402, 'stopped', null);

    const { rerender } = render(
      <MiniAppManageDrawer
        open
        serverId="srv-1"
        serverName="Host 1"
        appId="app-a"
        record={recA}
        serverStatus="ok"
        busyAction={null}
        error={null}
        onClose={onClose}
        onRefresh={async () => {}}
        onStart={async () => null}
        onStop={async () => null}
        onRestart={async () => null}
        onExportBackup={async () => ({ status: 'downloaded', filename: 'a.tar.gz', sizeBytes: 10 })}
        onUninstall={() => new Promise<boolean>((res) => { resolveUninstallA = res; })}
        onLoadLogs={async () => ({ appId: 'app-a', lines: ['a'], truncated: false, totalLines: 1 })}
        onLoadSchema={async () => ({ appId: 'app-a', available: false, reason: 'app_not_running', statusCode: null, schema: null })}
        onClearError={() => {}}
      />,
    );

    expect(screen.getByTestId('ma-storage-value').textContent).toBe('miniApps.storage.sqlite');
    expect(screen.getByTestId('ma-uptime-value').textContent).not.toBe('—');

    fireEvent.click(screen.getByTestId('ma-action-uninstall'));
    fireEvent.click(screen.getByTestId('ma-confirm-uninstall-btn'));

    // Switch drawer to app-b before app-a uninstall resolves.
    rerender(
      <MiniAppManageDrawer
        open
        serverId="srv-1"
        serverName="Host 1"
        appId="app-b"
        record={recB}
        serverStatus="ok"
        busyAction={null}
        error={null}
        onClose={onClose}
        onRefresh={async () => {}}
        onStart={async () => null}
        onStop={async () => null}
        onRestart={async () => null}
        onExportBackup={async () => ({ status: 'downloaded', filename: 'b.tar.gz', sizeBytes: 10 })}
        onUninstall={async () => true}
        onLoadLogs={async () => ({ appId: 'app-b', lines: ['b'], truncated: false, totalLines: 1 })}
        onLoadSchema={async () => ({ appId: 'app-b', available: false, reason: 'app_not_running', statusCode: null, schema: null })}
        onClearError={() => {}}
      />,
    );

    await act(async () => {
      resolveUninstallA(true);
    });
    // App A resolving late MUST NOT close App B's drawer!
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('ma-storage-value').textContent).toBe('miniApps.storage.unknown');
    expect(screen.getByTestId('ma-uptime-value').textContent).toBe('—');
  });

  it('follows logs cleanly with non-overlapping timer while visible and keeps Schema on-demand', async () => {
    vi.useFakeTimers();
    const rec = makeRecord('logs-app', 'Logs App', 18404, 'healthy');
    const onLoadLogs = vi.fn()
      .mockResolvedValueOnce({ appId: 'logs-app', lines: ['line 1'], truncated: false, totalLines: 1 })
      .mockResolvedValueOnce({ appId: 'logs-app', lines: ['line 1', 'line 2'], truncated: false, totalLines: 2 });
    const onLoadSchema = vi.fn(async () => ({ appId: 'logs-app', available: true, statusCode: 200, schema: { ok: true } }));

    render(
      <MiniAppManageDrawer
        open
        serverId="srv-1"
        serverName="Host 1"
        appId="logs-app"
        record={rec}
        serverStatus="ok"
        busyAction={null}
        error={null}
        initialTab="logs"
        onClose={() => {}}
        onRefresh={async () => {}}
        onStart={async () => null}
        onStop={async () => null}
        onRestart={async () => null}
        onExportBackup={async () => ({ status: 'downloaded', filename: 'x.tar.gz', sizeBytes: 1 })}
        onUninstall={async () => true}
        onLoadLogs={onLoadLogs}
        onLoadSchema={onLoadSchema}
        onClearError={() => {}}
      />,
    );

    await act(async () => { await Promise.resolve(); });
    expect(onLoadLogs).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('ma-logs-viewer').textContent).toContain('line 1');

    await act(async () => {
      vi.advanceTimersByTime(3_100);
      await Promise.resolve();
    });
    expect(onLoadLogs).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('ma-logs-viewer').textContent).toContain('line 2');

    // Switching to Schema fetches Schema once and stops log polling.
    fireEvent.click(screen.getByTestId('ma-tab-schema'));
    await act(async () => { await Promise.resolve(); });
    expect(onLoadSchema).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(10_000);
      await Promise.resolve();
    });
    expect(onLoadLogs).toHaveBeenCalledTimes(2);
    expect(onLoadSchema).toHaveBeenCalledTimes(1);
  });

  it('formats uptime via localized keys with leading zero units omitted', () => {
    const now = 1_700_000_000_000;
    expect(formatMiniAppUptime(dummyT, null, now)).toBe('—');
    expect(formatMiniAppUptime(dummyT, now - 5_000, now)).toBe('miniApps.duration.s:s=5');
    expect(formatMiniAppUptime(dummyT, now - 125_000, now)).toBe('miniApps.duration.ms:m=2:s=5');
    expect(formatMiniAppUptime(dummyT, now - 3_725_000, now)).toBe('miniApps.duration.hms:h=1:m=2:s=5');
  });

  it('maintains exact miniApps key parity (82 keys) and 4 MB backup copy across all 7 locales', () => {
    const localesDir = resolve(dirname(fileURLToPath(import.meta.url)), '../src/i18n/locales');
    const flatten = (obj: Record<string, unknown>, prefix = ''): string[] => {
      const out: string[] = [];
      for (const [k, v] of Object.entries(obj)) {
        const key = prefix ? `${prefix}.${k}` : k;
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          out.push(...flatten(v as Record<string, unknown>, key));
        } else {
          out.push(key);
        }
      }
      return out.sort();
    };
    const enJson = JSON.parse(readFileSync(resolve(localesDir, 'en.json'), 'utf8')) as { miniApps?: Record<string, unknown> };
    expect(enJson.miniApps).toBeDefined();
    const expected = flatten(enJson.miniApps!);
    expect(expected.length).toBe(82);
    for (const loc of ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko']) {
      const json = JSON.parse(readFileSync(resolve(localesDir, `${loc}.json`), 'utf8')) as { miniApps?: { error?: { backupTooLarge?: string } } & Record<string, unknown> };
      expect(json.miniApps, `${loc} missing miniApps`).toBeDefined();
      expect(flatten(json.miniApps!), `${loc} key mismatch`).toEqual(expected);
      expect(json.miniApps?.error?.backupTooLarge ?? '').toMatch(/4\s*(MB|МБ)/);
    }
  });

  it('discards stale loadDetail responses/errors after stop/uninstall, keeps unconfirmed reconnect cards Checking, and updates port indexes', async () => {
    const healthyNotes = makeRecord('notes', 'Notes', 18401, 'healthy');
    const stoppedNotes = makeRecord('notes', 'Notes', 18401, 'stopped');
    const otherApp = makeRecord('dash', 'Dash', 18402, 'healthy');
    mockListMiniApps.mockResolvedValueOnce([healthyNotes, otherApp]);
    mockStopMiniApp.mockResolvedValue(stoppedNotes.runtime);
    mockUninstallMiniApp.mockResolvedValue({ appId: 'notes', keepBookmark: false });

    let hook!: ReturnType<typeof useMiniApps>;
    function Probe({ servers }: { servers: Array<{ id: string; name: string; online: boolean }> }) {
      hook = useMiniApps({
        bookmarks: [
          makeBookmark('bm-notes', 'Notes', 18401, 'notes', 'srv-1'),
          makeBookmark('bm-dash', 'Dash', 18402, 'dash', 'srv-1'),
        ],
        servers,
        enabled: true,
      });
      return (
        <LocalPreviewBookmarksView
          bookmarks={[
            makeBookmark('bm-notes', 'Notes', 18401, 'notes', 'srv-1'),
            makeBookmark('bm-dash', 'Dash', 18402, 'dash', 'srv-1'),
          ]}
          servers={servers}
          currentServerId="srv-1"
          filter="all"
          loading={false}
          saving={false}
          error={null}
          onLaunch={() => {}}
          onEdit={() => {}}
          onTogglePin={() => {}}
          onDelete={() => {}}
          miniAppsByKey={hook.appsByKey}
          miniAppsByPortKey={hook.appsByPortKey}
          miniAppHealthConfirmedByKey={hook.healthConfirmedByKey}
          miniAppServerStatusById={hook.serverStatusById}
        />
      );
    }

    const { rerender } = render(<Probe servers={[{ id: 'srv-1', name: 'S1', online: true }]} />);
    await waitFor(() => expect(hook.serverStatusById['srv-1']).toBe('ok'));

    // 1. Delayed healthy detail MUST NOT roll back stop() in appsByKey or appsByPortKey.
    let resolveStaleDetail!: (r: MiniAppRecord) => void;
    mockGetMiniApp.mockImplementationOnce(() => new Promise((res) => { resolveStaleDetail = res; }));
    let detailPromise!: Promise<MiniAppRecord | null>;
    act(() => {
      detailPromise = hook.loadDetail('srv-1', 'notes');
    });
    await act(async () => {
      await hook.stop('srv-1', 'notes');
    });
    await act(async () => {
      resolveStaleDetail(healthyNotes);
      expect(await detailPromise).toBeNull();
    });
    expect(hook.appsByKey[miniAppRecordKey('srv-1', 'notes')]?.runtime.state).toBe('stopped');
    expect(hook.appsByPortKey[miniAppPortKey('srv-1', 18401)]?.runtime.state).toBe('stopped');

    // 2. Delayed detail error MUST NOT flip serverStatusById after stop().
    let rejectStaleDetail!: (err: unknown) => void;
    mockGetMiniApp.mockImplementationOnce(() => new Promise((_res, rej) => { rejectStaleDetail = rej; }));
    let staleErrPromise!: Promise<MiniAppRecord | null>;
    act(() => {
      staleErrPromise = hook.loadDetail('srv-1', 'notes');
    });
    await act(async () => {
      await hook.stop('srv-1', 'notes');
    });
    await act(async () => {
      rejectStaleDetail(new ApiError(503, 'daemon_offline'));
      expect(await staleErrPromise).toBeNull();
    });
    expect(hook.serverStatusById['srv-1']).toBe('ok');

    // 3. Offline -> reconnect with hanging list keeps cards 'unknown', never stale green Running.
    rerender(<Probe servers={[{ id: 'srv-1', name: 'S1', online: false }]} />);
    await waitFor(() => expect(hook.serverStatusById['srv-1']).toBe('offline'));

    mockListMiniApps.mockImplementationOnce(() => new Promise(() => {}));
    rerender(<Probe servers={[{ id: 'srv-1', name: 'S1', online: true }]} />);
    await waitFor(() => expect(hook.serverStatusById['srv-1']).toBe('loading'));
    expect(screen.getByTestId('lpb-card-bm-notes').querySelector('[data-state="unknown"]')).not.toBeNull();
    expect(screen.getByTestId('lpb-card-bm-dash').querySelector('[data-state="unknown"]')).not.toBeNull();

    // 4. Single-app loadDetail confirms ONLY that app (and updates port index cleanly) without promoting whole server.
    const movedNotes = makeRecord('notes', 'Notes', 18409, 'healthy');
    mockGetMiniApp.mockResolvedValueOnce(movedNotes);
    await act(async () => {
      await hook.loadDetail('srv-1', 'notes');
    });
    expect(hook.serverStatusById['srv-1']).toBe('loading');
    expect(hook.appsByPortKey[miniAppPortKey('srv-1', 18401)]).toBeUndefined();
    expect(hook.appsByPortKey[miniAppPortKey('srv-1', 18409)]?.manifest.id).toBe('notes');
    expect(screen.getByTestId('lpb-card-bm-notes').querySelector('[data-state="healthy"]')).not.toBeNull();
    expect(screen.getByTestId('lpb-card-bm-dash').querySelector('[data-state="unknown"]')).not.toBeNull();

    // 5. Delayed healthy detail MUST NOT resurrect an uninstalled app.
    let resolveAfterUninstall!: (r: MiniAppRecord) => void;
    mockGetMiniApp.mockImplementationOnce(() => new Promise((res) => { resolveAfterUninstall = res; }));
    let afterUninstallPromise!: Promise<MiniAppRecord | null>;
    act(() => {
      afterUninstallPromise = hook.loadDetail('srv-1', 'notes');
    });
    await act(async () => {
      await hook.uninstall('srv-1', 'notes', false);
    });
    await act(async () => {
      resolveAfterUninstall(movedNotes);
      expect(await afterUninstallPromise).toBeNull();
    });
    expect(hook.appsByKey[miniAppRecordKey('srv-1', 'notes')]).toBeUndefined();
    expect(hook.appsByPortKey[miniAppPortKey('srv-1', 18409)]).toBeUndefined();
  });

  it('drops delayed backup exports on account switch and closes drawer clearing staged Web Share backup', async () => {
    let resolveBackup!: (res: { blob: Blob; filename: string; sizeBytes: number }) => void;
    let capturedSignal: AbortSignal | undefined;
    mockDownloadMiniAppBackup.mockImplementationOnce((_srv: string, _app: string, sig?: AbortSignal) => {
      capturedSignal = sig;
      return new Promise((res) => { resolveBackup = res; });
    });

    let hook!: ReturnType<typeof useMiniApps>;
    function HookHost() {
      hook = useMiniApps({ bookmarks: [], servers: [], enabled: false });
      return null;
    }
    render(<HookHost />);

    let exportPromise!: Promise<unknown>;
    act(() => {
      exportPromise = hook.exportBackup('srv-1', 'notes');
    });
    expect(mockDownloadMiniAppBackup).toHaveBeenCalledTimes(1);
    expect(capturedSignal?.aborted).toBe(false);

    // Switch account before the backup blob finishes downloading.
    act(() => {
      switchMockAccount('user-2');
    });
    expect(capturedSignal?.aborted).toBe(true);

    let exportResult: unknown;
    await act(async () => {
      resolveBackup({ blob: new Blob(['secret'], { type: 'application/gzip' }), filename: 'notes.tar.gz', sizeBytes: 6 });
      exportResult = await exportPromise;
    });
    expect(exportResult).toEqual({ status: 'stale', filename: '', sizeBytes: 0 });
    expect(mockShareBlobOrDownload).not.toHaveBeenCalled();

    // Control: normal export under active account delivers normally.
    mockShareBlobOrDownload.mockResolvedValueOnce('downloaded');
    mockDownloadMiniAppBackup.mockResolvedValueOnce({ blob: new Blob(['ok'], { type: 'application/gzip' }), filename: 'ok.tar.gz', sizeBytes: 2 });
    const okRes = await hook.exportBackup('srv-1', 'notes');
    expect(okRes.status).toBe('downloaded');
    expect(mockShareBlobOrDownload).toHaveBeenCalledTimes(1);

    // Staged Web Share backup in drawer closes and clears on account switch.
    const onClose = vi.fn();
    const stagedBlob = new Blob(['staged'], { type: 'application/gzip' });
    render(
      <MiniAppManageDrawer
        open
        serverId="srv-1"
        serverName="Host 1"
        appId="notes"
        record={makeRecord('notes', 'Notes', 18401, 'healthy')}
        serverStatus="ok"
        busyAction={null}
        error={null}
        onClose={onClose}
        onRefresh={async () => {}}
        onStart={async () => null}
        onStop={async () => null}
        onRestart={async () => null}
        onExportBackup={async () => ({ status: 'ready', filename: 'staged.tar.gz', sizeBytes: 6, blob: stagedBlob })}
        onUninstall={async () => true}
        onLoadLogs={async () => ({ appId: 'notes', lines: [], truncated: false, totalLines: 0 })}
        onLoadSchema={async () => ({ appId: 'notes', available: false, reason: 'app_not_running', statusCode: null, schema: null })}
        onClearError={() => {}}
      />,
    );
    fireEvent.click(screen.getByTestId('ma-action-backup'));
    await waitFor(() => expect(screen.getByTestId('ma-save-backup-btn')).toBeTruthy());

    act(() => {
      switchMockAccount('user-3');
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('ma-save-backup-btn')).toBeNull();
  });

  it('hides stale PID and stops uptime ticking in drawer while reconnecting until confirmed', () => {
    vi.useFakeTimers();
    const rec = makeRecord('notes', 'Notes', 18401, 'healthy');
    const { rerender } = render(
      <MiniAppManageDrawer
        open
        serverId="srv-1"
        serverName="Host 1"
        appId="notes"
        record={rec}
        serverStatus="loading"
        recordConfirmed={false}
        busyAction={null}
        error={null}
        onClose={() => {}}
        onRefresh={async () => {}}
        onStart={async () => null}
        onStop={async () => null}
        onRestart={async () => null}
        onExportBackup={async () => ({ status: 'downloaded', filename: 'x.tar.gz', sizeBytes: 1 })}
        onUninstall={async () => true}
        onLoadLogs={async () => ({ appId: 'notes', lines: [], truncated: false, totalLines: 0 })}
        onLoadSchema={async () => ({ appId: 'notes', available: false, reason: 'app_not_running', statusCode: null, schema: null })}
        onClearError={() => {}}
      />,
    );
    expect(screen.getByTestId('ma-uptime-value').textContent).toBe('—');
    expect(screen.getByTestId('ma-manage-drawer').querySelector('[data-state="unknown"]')).not.toBeNull();
    expect(screen.getByTestId('ma-stale-banner')).toBeTruthy();

    rerender(
      <MiniAppManageDrawer
        open
        serverId="srv-1"
        serverName="Host 1"
        appId="notes"
        record={rec}
        serverStatus="loading"
        recordConfirmed
        busyAction={null}
        error={null}
        onClose={() => {}}
        onRefresh={async () => {}}
        onStart={async () => null}
        onStop={async () => null}
        onRestart={async () => null}
        onExportBackup={async () => ({ status: 'downloaded', filename: 'x.tar.gz', sizeBytes: 1 })}
        onUninstall={async () => true}
        onLoadLogs={async () => ({ appId: 'notes', lines: [], truncated: false, totalLines: 0 })}
        onLoadSchema={async () => ({ appId: 'notes', available: false, reason: 'app_not_running', statusCode: null, schema: null })}
        onClearError={() => {}}
      />,
    );
    expect(screen.getByTestId('ma-uptime-value').textContent).not.toBe('—');
    expect(screen.getByTestId('ma-manage-drawer').querySelector('[data-state="healthy"]')).not.toBeNull();
  });

  it('preserves full description across slim list polls even when crashLogTail is empty', async () => {
    const longDesc = 'A'.repeat(210);
    const shortDesc = 'A'.repeat(120);
    const slimRec = makeRecord('notes', 'Notes', 18401, 'healthy');
    slimRec.manifest.description = shortDesc;
    const fullRec = makeRecord('notes', 'Notes', 18401, 'healthy');
    fullRec.manifest.description = longDesc;

    mockListMiniApps
      .mockResolvedValueOnce([slimRec])
      .mockResolvedValueOnce([slimRec]);
    mockGetMiniApp.mockResolvedValueOnce(fullRec);

    let hook!: ReturnType<typeof useMiniApps>;
    function Probe() {
      hook = useMiniApps({
        bookmarks: [makeBookmark('bm-1', 'Notes', 18401, 'notes', 'srv-1')],
        servers: [{ id: 'srv-1', name: 'S1', online: true }],
        enabled: true,
      });
      return null;
    }
    render(<Probe />);
    await waitFor(() => expect(hook.appsByKey[miniAppRecordKey('srv-1', 'notes')]).toBeDefined());

    await act(async () => {
      await hook.loadDetail('srv-1', 'notes');
    });
    expect(hook.appsByKey[miniAppRecordKey('srv-1', 'notes')]?.manifest.description.length).toBe(210);

    await act(async () => {
      await hook.refresh('srv-1');
    });
    expect(hook.appsByKey[miniAppRecordKey('srv-1', 'notes')]?.manifest.description.length).toBe(210);
    expect(hook.appsByPortKey[miniAppPortKey('srv-1', 18401)]?.manifest.description.length).toBe(210);
  });

  it('coalesces overlapping log follow, manual refresh, and visibilitychange fetches', async () => {
    let resolveFirst!: (res: { appId: string; lines: string[]; truncated: boolean; totalLines: number }) => void;
    let resolveSecond!: (res: { appId: string; lines: string[]; truncated: boolean; totalLines: number }) => void;
    const onLoadLogs = vi.fn()
      .mockImplementationOnce(() => new Promise((res) => { resolveFirst = res; }))
      .mockImplementationOnce(() => new Promise((res) => { resolveSecond = res; }));

    render(
      <MiniAppManageDrawer
        open
        serverId="srv-1"
        serverName="Host 1"
        appId="logs-app"
        record={makeRecord('logs-app', 'Logs App', 18404, 'healthy')}
        serverStatus="ok"
        busyAction={null}
        error={null}
        initialTab="logs"
        onClose={() => {}}
        onRefresh={async () => {}}
        onStart={async () => null}
        onStop={async () => null}
        onRestart={async () => null}
        onExportBackup={async () => ({ status: 'downloaded', filename: 'x.tar.gz', sizeBytes: 1 })}
        onUninstall={async () => true}
        onLoadLogs={onLoadLogs}
        onLoadSchema={async () => ({ appId: 'logs-app', available: false, reason: 'app_not_running', statusCode: null, schema: null })}
        onClearError={() => {}}
      />,
    );

    expect(onLoadLogs).toHaveBeenCalledTimes(1);

    // Trigger manual refresh & foreground visibilitychange while first request is still pending.
    fireEvent.click(screen.getByTestId('ma-logs-refresh'));
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(onLoadLogs).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirst({ appId: 'logs-app', lines: ['first'], truncated: false, totalLines: 1 });
      await Promise.resolve();
    });
    // Exactly one coalesced follow-up fetch runs after the first settles.
    expect(onLoadLogs).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveSecond({ appId: 'logs-app', lines: ['second'], truncated: false, totalLines: 1 });
      await Promise.resolve();
    });
    expect(screen.getByTestId('ma-logs-viewer').textContent).toContain('second');
  });

  it('orders LIST and GET reads uniformly across both directions, deletes, errors, and leave/re-enter without stale green', async () => {
    const healthyNotes = makeRecord('notes', 'Notes', 18401, 'healthy');
    const stoppedNotes = makeRecord('notes', 'Notes', 18401, 'stopped');
    const movedHealthyNotes = makeRecord('notes', 'Notes', 18408, 'healthy');
    const dashHealthy = makeRecord('dash', 'Dash', 18402, 'healthy');

    // Initial LIST settles with notes=healthy, dash=healthy.
    mockListMiniApps.mockResolvedValueOnce([healthyNotes, dashHealthy]);

    let hook!: ReturnType<typeof useMiniApps>;
    function Probe({ visible }: { visible: boolean }) {
      const bookmarks = visible ? [makeBookmark('bm-notes', 'Notes', 18401, 'notes', 'srv-1')] : [];
      hook = useMiniApps({
        bookmarks,
        servers: [{ id: 'srv-1', name: 'S1', online: true }],
        enabled: true,
      });
      return (
        <>
          <LocalPreviewBookmarksView
            bookmarks={bookmarks}
            servers={[{ id: 'srv-1', name: 'S1', online: true }]}
            currentServerId="srv-1"
            filter="all"
            loading={false}
            saving={false}
            error={null}
            onLaunch={() => {}}
            onEdit={() => {}}
            onTogglePin={() => {}}
            onDelete={() => {}}
            miniAppsByKey={hook.appsByKey}
            miniAppsByPortKey={hook.appsByPortKey}
            miniAppHealthConfirmedByKey={hook.healthConfirmedByKey}
            miniAppServerStatusById={hook.serverStatusById}
          />
          <MiniAppManageDrawer
            open={visible}
            serverId="srv-1"
            serverName="S1"
            appId="notes"
            record={hook.appsByKey[miniAppRecordKey('srv-1', 'notes')] ?? null}
            recordConfirmed={Boolean(hook.healthConfirmedByKey[miniAppRecordKey('srv-1', 'notes')])}
            serverStatus={hook.serverStatusById['srv-1']}
            busyAction={null}
            error={null}
            onClose={() => {}}
            onRefresh={async () => {}}
            onStart={async () => null}
            onStop={async () => null}
            onRestart={async () => null}
            onExportBackup={async () => ({ status: 'downloaded', filename: 'x.tar.gz', sizeBytes: 1 })}
            onUninstall={async () => true}
            onLoadLogs={async () => ({ appId: 'notes', lines: [], truncated: false, totalLines: 0 })}
            onLoadSchema={async () => ({ appId: 'notes', available: false, reason: 'app_not_running', statusCode: null, schema: null })}
            onClearError={() => {}}
          />
        </>
      );
    }

    const { rerender } = render(<Probe visible />);
    await waitFor(() => expect(hook.serverStatusById['srv-1']).toBe('ok'));
    expect(screen.getByTestId('lpb-card-bm-notes').querySelector('[data-state="healthy"]')).not.toBeNull();

    // 1. Counterexample 1: older GET(healthy) starts first, newer LIST(stopped) wins, late GET MUST NOT restore Running (but may supplement description).
    let resolveOldGet!: (r: MiniAppRecord) => void;
    mockGetMiniApp.mockImplementationOnce(() => new Promise((res) => { resolveOldGet = res; }));
    let oldGetPromise!: Promise<MiniAppRecord | null>;
    act(() => {
      oldGetPromise = hook.loadDetail('srv-1', 'notes');
    });
    const slimStopped = { ...stoppedNotes, manifest: { ...stoppedNotes.manifest, description: 'Short' } };
    mockListMiniApps.mockResolvedValueOnce([slimStopped, dashHealthy]);
    await act(async () => {
      await hook.refresh('srv-1');
    });
    expect(hook.appsByKey[miniAppRecordKey('srv-1', 'notes')]?.runtime.state).toBe('stopped');

    const richOldHealthy = { ...healthyNotes, manifest: { ...healthyNotes.manifest, description: 'Long static detail from same manifest' } };
    await act(async () => {
      resolveOldGet(richOldHealthy);
      expect(await oldGetPromise).toBeNull();
    });
    expect(hook.appsByKey[miniAppRecordKey('srv-1', 'notes')]?.runtime.state).toBe('stopped');
    expect(hook.appsByKey[miniAppRecordKey('srv-1', 'notes')]?.manifest.description).toBe('Long static detail from same manifest');
    expect(hook.appsByPortKey[miniAppPortKey('srv-1', 18401)]?.runtime.state).toBe('stopped');
    expect(screen.getByTestId('lpb-card-bm-notes').querySelector('[data-state="stopped"]')).not.toBeNull();

    // 2. Reverse order: older LIST(healthy) starts first, newer GET(stopped/moved) wins, late LIST MUST NOT overwrite notes or revert port index.
    let resolveOldList!: (recs: MiniAppRecord[]) => void;
    mockListMiniApps.mockImplementationOnce(() => new Promise((res) => { resolveOldList = res; }));
    act(() => {
      void hook.refresh('srv-1');
    });
    mockGetMiniApp.mockResolvedValueOnce(movedHealthyNotes);
    await act(async () => {
      await hook.loadDetail('srv-1', 'notes');
    });
    expect(hook.appsByPortKey[miniAppPortKey('srv-1', 18408)]?.manifest.id).toBe('notes');
    expect(hook.appsByPortKey[miniAppPortKey('srv-1', 18401)]).toBeUndefined();

    await act(async () => {
      resolveOldList([stoppedNotes, dashHealthy]);
    });
    expect(hook.appsByKey[miniAppRecordKey('srv-1', 'notes')]?.runtime.state).toBe('healthy');
    expect(hook.appsByPortKey[miniAppPortKey('srv-1', 18408)]?.manifest.id).toBe('notes');
    expect(hook.appsByPortKey[miniAppPortKey('srv-1', 18401)]).toBeUndefined();

    // 3. Newer LIST deletes notes; late older GET MUST NOT resurrect it or flip serverStatus on late error.
    let resolveStaleAfterDelete!: (r: MiniAppRecord) => void;
    mockGetMiniApp.mockImplementationOnce(() => new Promise((res) => { resolveStaleAfterDelete = res; }));
    let staleDeletePromise!: Promise<MiniAppRecord | null>;
    act(() => {
      staleDeletePromise = hook.loadDetail('srv-1', 'notes');
    });
    mockListMiniApps.mockResolvedValueOnce([dashHealthy]);
    await act(async () => {
      await hook.refresh('srv-1');
    });
    expect(hook.appsByKey[miniAppRecordKey('srv-1', 'notes')]).toBeUndefined();
    expect(hook.appsByPortKey[miniAppPortKey('srv-1', 18408)]).toBeUndefined();
    await act(async () => {
      resolveStaleAfterDelete(movedHealthyNotes);
      expect(await staleDeletePromise).toBeNull();
    });
    expect(hook.appsByKey[miniAppRecordKey('srv-1', 'notes')]).toBeUndefined();

    let rejectOldErr!: (err: unknown) => void;
    mockGetMiniApp.mockImplementationOnce(() => new Promise((_res, rej) => { rejectOldErr = rej; }));
    let oldErrPromise!: Promise<MiniAppRecord | null>;
    act(() => {
      oldErrPromise = hook.loadDetail('srv-1', 'dash');
    });
    mockListMiniApps.mockResolvedValueOnce([healthyNotes, dashHealthy]);
    await act(async () => {
      await hook.refresh('srv-1');
    });
    await act(async () => {
      rejectOldErr(new ApiError(503, 'daemon_offline'));
      expect(await oldErrPromise).toBeNull();
    });
    expect(hook.serverStatusById['srv-1']).toBe('ok');

    // 4. Normal background refresh while 'ok' does NOT flicker to unknown.
    let resolveBgPoll!: (recs: MiniAppRecord[]) => void;
    mockListMiniApps.mockImplementationOnce(() => new Promise((res) => { resolveBgPoll = res; }));
    act(() => {
      void hook.refresh('srv-1');
    });
    expect(hook.serverStatusById['srv-1']).toBe('ok');
    expect(screen.getByTestId('lpb-card-bm-notes').querySelector('[data-state="healthy"]')).not.toBeNull();
    await act(async () => {
      resolveBgPoll([healthyNotes, dashHealthy]);
    });

    // 5. Counterexample 2: leaving visible polling set clears ok -> idle & confirmation; re-entering with hanging LIST shows Checking (unknown), never stale green.
    rerender(<Probe visible={false} />);
    await waitFor(() => expect(hook.serverStatusById['srv-1']).toBe('idle'));
    expect(hook.healthConfirmedByKey[miniAppRecordKey('srv-1', 'notes')]).toBeUndefined();

    mockListMiniApps.mockImplementationOnce(() => new Promise(() => {}));
    rerender(<Probe visible />);
    await waitFor(() => expect(hook.serverStatusById['srv-1']).toBe('loading'));
    expect(screen.getByTestId('lpb-card-bm-notes').querySelector('[data-state="unknown"]')).not.toBeNull();
    expect(screen.getByTestId('ma-manage-drawer').querySelector('[data-state="unknown"]')).not.toBeNull();
    expect(screen.getByTestId('ma-uptime-value').textContent).toBe('—');
  });

  it('keeps card and drawer unconfirmed when miniAppHealthConfirmedByKey/recordConfirmed is false even if serverStatus is ok', () => {
    const rec = makeRecord('notes', 'Notes', 18401, 'healthy');
    render(
      <>
        <LocalPreviewBookmarksView
          bookmarks={[makeBookmark('bm-notes', 'Notes', 18401, 'notes', 'srv-1')]}
          servers={[{ id: 'srv-1', name: 'S1', online: true }]}
          currentServerId="srv-1"
          filter="all"
          loading={false}
          saving={false}
          error={null}
          onLaunch={() => {}}
          onEdit={() => {}}
          onTogglePin={() => {}}
          onDelete={() => {}}
          miniAppsByKey={{ [miniAppRecordKey('srv-1', 'notes')]: rec }}
          miniAppHealthConfirmedByKey={{}}
          miniAppServerStatusById={{ 'srv-1': 'ok' }}
        />
        <MiniAppManageDrawer
          open
          serverId="srv-1"
          serverName="S1"
          appId="notes"
          record={rec}
          recordConfirmed={false}
          serverStatus="ok"
          busyAction={null}
          error={null}
          onClose={() => {}}
          onRefresh={async () => {}}
          onStart={async () => null}
          onStop={async () => null}
          onRestart={async () => null}
          onExportBackup={async () => ({ status: 'downloaded', filename: 'x.tar.gz', sizeBytes: 1 })}
          onUninstall={async () => true}
          onLoadLogs={async () => ({ appId: 'notes', lines: [], truncated: false, totalLines: 0 })}
          onLoadSchema={async () => ({ appId: 'notes', available: false, reason: 'app_not_running', statusCode: null, schema: null })}
          onClearError={() => {}}
        />
      </>,
    );
    expect(screen.getByTestId('lpb-card-bm-notes').querySelector('[data-state="unknown"]')).not.toBeNull();
    expect(screen.getByTestId('ma-manage-drawer').querySelector('[data-state="unknown"]')).not.toBeNull();
    expect(screen.getByTestId('ma-uptime-value').textContent).toBe('—');
  });

  it('orders reachability errors uniformly across LIST/GET/501 and preserves appsByPortKey reference on identical polls', async () => {
    const notesHealthy = makeRecord('notes', 'Notes', 18401, 'healthy');
    const dashHealthy = makeRecord('dash', 'Dash', 18402, 'healthy');
    mockListMiniApps.mockResolvedValueOnce([notesHealthy, dashHealthy]);

    let hook!: ReturnType<typeof useMiniApps>;
    function Probe() {
      const bookmarks = [
        makeBookmark('bm-notes', 'Notes', 18401, 'notes', 'srv-1'),
        makeBookmark('bm-dash', 'Dash', 18402, 'dash', 'srv-1'),
      ];
      hook = useMiniApps({
        bookmarks,
        servers: [{ id: 'srv-1', name: 'S1', online: true }],
        enabled: true,
      });
      return (
        <LocalPreviewBookmarksView
          bookmarks={bookmarks}
          servers={[{ id: 'srv-1', name: 'S1', online: true }]}
          currentServerId="srv-1"
          filter="all"
          loading={false}
          saving={false}
          error={null}
          onLaunch={() => {}}
          onEdit={() => {}}
          onTogglePin={() => {}}
          onDelete={() => {}}
          miniAppsByKey={hook.appsByKey}
          miniAppsByPortKey={hook.appsByPortKey}
          miniAppHealthConfirmedByKey={hook.healthConfirmedByKey}
          miniAppServerStatusById={hook.serverStatusById}
        />
      );
    }

    render(<Probe />);
    await waitFor(() => expect(hook.serverStatusById['srv-1']).toBe('ok'));

    // P2: identical consecutive LIST polls preserve appsByPortKey reference.
    const portMapBefore = hook.appsByPortKey;
    mockListMiniApps.mockResolvedValueOnce([notesHealthy, dashHealthy]);
    await act(async () => {
      await hook.refresh('srv-1');
    });
    expect(hook.appsByPortKey).toBe(portMapBefore);

    // Counterexample ①: older LIST(healthy) hangs; newer GET fails 503 offline; late LIST MUST NOT restore green Running.
    let resolveOldHealthyList!: (recs: MiniAppRecord[]) => void;
    mockListMiniApps.mockImplementationOnce(() => new Promise((res) => { resolveOldHealthyList = res; }));
    act(() => {
      void hook.refresh('srv-1');
    });
    mockGetMiniApp.mockRejectedValueOnce(new ApiError(503, 'daemon_offline'));
    await act(async () => {
      await hook.loadDetail('srv-1', 'notes');
    });
    expect(hook.serverStatusById['srv-1']).toBe('offline');
    expect(screen.getByTestId('lpb-card-bm-notes').querySelector('[data-state="offline"]')).not.toBeNull();

    await act(async () => {
      resolveOldHealthyList([notesHealthy, dashHealthy]);
    });
    expect(hook.serverStatusById['srv-1']).toBe('offline');
    expect(screen.getByTestId('lpb-card-bm-notes').querySelector('[data-state="offline"]')).not.toBeNull();
    expect(hook.healthConfirmedByKey[miniAppRecordKey('srv-1', 'notes')]).toBeUndefined();

    // Recovery after offline: single-app GET confirms ONLY notes (moves server offline->loading, dash stays unknown).
    mockGetMiniApp.mockResolvedValueOnce(notesHealthy);
    await act(async () => {
      await hook.loadDetail('srv-1', 'notes');
    });
    expect(hook.serverStatusById['srv-1']).toBe('loading');
    expect(screen.getByTestId('lpb-card-bm-notes').querySelector('[data-state="healthy"]')).not.toBeNull();
    expect(screen.getByTestId('lpb-card-bm-dash').querySelector('[data-state="unknown"]')).not.toBeNull();

    // Counterexample ②: older LIST hangs then rejects 503 AFTER newer GET confirmed notes; MUST NOT flip offline or clear notes.
    let rejectOldList!: (err: unknown) => void;
    mockListMiniApps.mockImplementationOnce(() => new Promise((_res, rej) => { rejectOldList = rej; }));
    act(() => {
      void hook.refresh('srv-1');
    });
    mockGetMiniApp.mockResolvedValueOnce(notesHealthy);
    await act(async () => {
      await hook.loadDetail('srv-1', 'notes');
    });
    await act(async () => {
      rejectOldList(new ApiError(503, 'daemon_offline'));
    });
    expect(hook.serverStatusById['srv-1']).toBe('loading');
    expect(screen.getByTestId('lpb-card-bm-notes').querySelector('[data-state="healthy"]')).not.toBeNull();

    // Cross-app old 501 error MUST NOT mark server unsupported or clear newer app confirmation or block polling.
    let rejectOldUnsupported!: (err: unknown) => void;
    mockGetMiniApp.mockImplementationOnce(() => new Promise((_res, rej) => { rejectOldUnsupported = rej; }));
    let oldUnsupportedPromise!: Promise<MiniAppRecord | null>;
    act(() => {
      oldUnsupportedPromise = hook.loadDetail('srv-1', 'dash');
    });
    mockGetMiniApp.mockResolvedValueOnce(notesHealthy);
    await act(async () => {
      await hook.loadDetail('srv-1', 'notes');
    });
    await act(async () => {
      rejectOldUnsupported(new ApiError(501, 'unsupported'));
      expect(await oldUnsupportedPromise).toBeNull();
    });
    expect(hook.serverStatusById['srv-1']).toBe('loading');
    expect(screen.getByTestId('lpb-card-bm-notes').querySelector('[data-state="healthy"]')).not.toBeNull();

    // Newest 501 marks unsupported, blocks older healthy LIST, and stops non-forced polling; fresh LIST recovers cleanly.
    let resolveStaleListBefore501!: (recs: MiniAppRecord[]) => void;
    mockListMiniApps.mockImplementationOnce(() => new Promise((res) => { resolveStaleListBefore501 = res; }));
    act(() => {
      void hook.refresh('srv-1');
    });
    mockGetMiniApp.mockRejectedValueOnce(new ApiError(501, 'unsupported'));
    await act(async () => {
      await hook.loadDetail('srv-1', 'notes');
    });
    expect(hook.serverStatusById['srv-1']).toBe('unsupported');
    await act(async () => {
      resolveStaleListBefore501([notesHealthy, dashHealthy]);
    });
    expect(hook.serverStatusById['srv-1']).toBe('unsupported');

    mockListMiniApps.mockResolvedValueOnce([notesHealthy, dashHealthy]);
    await act(async () => {
      await hook.refresh('srv-1');
    });
    expect(hook.serverStatusById['srv-1']).toBe('ok');
    expect(screen.getByTestId('lpb-card-bm-notes').querySelector('[data-state="healthy"]')).not.toBeNull();
  });

  it('rejects late start/restart success receipts after newer 503/501 or visibility-cycle changes while allowing fresh recovery actions', async () => {
    const notesHealthy = makeRecord('notes', 'Notes', 18401, 'healthy');
    const dashHealthy = makeRecord('dash', 'Dash', 18402, 'healthy');
    mockListMiniApps.mockResolvedValueOnce([notesHealthy, dashHealthy]);

    let hook!: ReturnType<typeof useMiniApps>;
    function Probe({ visible }: { visible: boolean }) {
      const bookmarks = visible
        ? [
            makeBookmark('bm-notes', 'Notes', 18401, 'notes', 'srv-1'),
            makeBookmark('bm-dash', 'Dash', 18402, 'dash', 'srv-1'),
          ]
        : [];
      hook = useMiniApps({
        bookmarks,
        servers: [{ id: 'srv-1', name: 'S1', online: true }],
        enabled: true,
      });
      return (
        <LocalPreviewBookmarksView
          bookmarks={bookmarks}
          servers={[{ id: 'srv-1', name: 'S1', online: true }]}
          currentServerId="srv-1"
          filter="all"
          loading={false}
          saving={false}
          error={null}
          onLaunch={() => {}}
          onEdit={() => {}}
          onTogglePin={() => {}}
          onDelete={() => {}}
          miniAppsByKey={hook.appsByKey}
          miniAppsByPortKey={hook.appsByPortKey}
          miniAppHealthConfirmedByKey={hook.healthConfirmedByKey}
          miniAppServerStatusById={hook.serverStatusById}
        />
      );
    }

    const { rerender } = render(<Probe visible />);
    await waitFor(() => expect(hook.serverStatusById['srv-1']).toBe('ok'));

    // 1. Counterexample: hang restart(healthy), newer LIST returns 503 offline, release old restart -> stays offline, no green dot, busy cleared, receipt returned.
    let resolveOldRestart!: (rt: MiniAppRecord['runtime']) => void;
    mockRestartMiniApp.mockImplementationOnce(() => new Promise((res) => { resolveOldRestart = res; }));
    let oldRestartPromise!: Promise<MiniAppRecord['runtime'] | null>;
    act(() => {
      oldRestartPromise = hook.restart('srv-1', 'notes');
    });
    expect(hook.busyByKey[miniAppRecordKey('srv-1', 'notes')]).toBe('restart');

    mockListMiniApps.mockRejectedValueOnce(new ApiError(503, 'daemon_offline'));
    await act(async () => {
      await hook.refresh('srv-1');
    });
    expect(hook.serverStatusById['srv-1']).toBe('offline');
    expect(screen.getByTestId('lpb-card-bm-notes').querySelector('[data-state="offline"]')).not.toBeNull();

    let returnedRuntime: MiniAppRecord['runtime'] | null = null;
    await act(async () => {
      resolveOldRestart(notesHealthy.runtime);
      returnedRuntime = await oldRestartPromise;
    });
    expect(returnedRuntime).toEqual(notesHealthy.runtime);
    expect(hook.busyByKey[miniAppRecordKey('srv-1', 'notes')]).toBeNull();
    expect(hook.serverStatusById['srv-1']).toBe('offline');
    expect(hook.healthConfirmedByKey[miniAppRecordKey('srv-1', 'notes')]).toBeUndefined();
    expect(screen.getByTestId('lpb-card-bm-notes').querySelector('[data-state="offline"]')).not.toBeNull();

    // 2. Same invariant for start() across newer 501 unsupported (does NOT clear unsupported or restore green).
    mockListMiniApps.mockResolvedValueOnce([notesHealthy, dashHealthy]);
    await act(async () => {
      await hook.refresh('srv-1');
    });
    expect(hook.serverStatusById['srv-1']).toBe('ok');

    let resolveOldStart!: (rt: MiniAppRecord['runtime']) => void;
    mockStartMiniApp.mockImplementationOnce(() => new Promise((res) => { resolveOldStart = res; }));
    let oldStartPromise!: Promise<MiniAppRecord['runtime'] | null>;
    act(() => {
      oldStartPromise = hook.start('srv-1', 'notes');
    });
    mockListMiniApps.mockRejectedValueOnce(new ApiError(501, 'unsupported'));
    await act(async () => {
      await hook.refresh('srv-1');
    });
    expect(hook.serverStatusById['srv-1']).toBe('unsupported');

    await act(async () => {
      resolveOldStart(notesHealthy.runtime);
      expect(await oldStartPromise).toEqual(notesHealthy.runtime);
    });
    expect(hook.serverStatusById['srv-1']).toBe('unsupported');
    expect(hook.busyByKey[miniAppRecordKey('srv-1', 'notes')]).toBeNull();
    expect(screen.getByTestId('lpb-card-bm-notes').querySelector('[data-state="unsupported"]')).not.toBeNull();

    // 3. Freshly initiated action AFTER 501 recovers cleanly for ONLY that app (server moves unsupported->loading, peer stays unknown).
    mockStartMiniApp.mockResolvedValueOnce(notesHealthy.runtime);
    await act(async () => {
      await hook.start('srv-1', 'notes');
    });
    expect(hook.serverStatusById['srv-1']).toBe('loading');
    expect(screen.getByTestId('lpb-card-bm-notes').querySelector('[data-state="healthy"]')).not.toBeNull();
    expect(screen.getByTestId('lpb-card-bm-dash').querySelector('[data-state="unknown"]')).not.toBeNull();

    // 4. Visibility-cycle change (leave -> re-enter with hanging fresh LIST): late restart receipt MUST NOT abort the new LIST or restore green.
    let resolveCycleRestart!: (rt: MiniAppRecord['runtime']) => void;
    mockRestartMiniApp.mockImplementationOnce(() => new Promise((res) => { resolveCycleRestart = res; }));
    let cycleRestartPromise!: Promise<MiniAppRecord['runtime'] | null>;
    act(() => {
      cycleRestartPromise = hook.restart('srv-1', 'notes');
    });

    rerender(<Probe visible={false} />);
    await waitFor(() => expect(hook.serverStatusById['srv-1']).toBe('idle'));

    let newCycleSignal: AbortSignal | undefined;
    mockListMiniApps.mockImplementationOnce((_srv: string, sig?: AbortSignal) => {
      newCycleSignal = sig;
      return new Promise(() => {});
    });
    rerender(<Probe visible />);
    await waitFor(() => expect(hook.serverStatusById['srv-1']).toBe('loading'));
    expect(newCycleSignal?.aborted).toBe(false);

    await act(async () => {
      resolveCycleRestart(notesHealthy.runtime);
      expect(await cycleRestartPromise).toEqual(notesHealthy.runtime);
    });
    expect(newCycleSignal?.aborted).toBe(false);
    expect(hook.serverStatusById['srv-1']).toBe('loading');
    expect(hook.healthConfirmedByKey[miniAppRecordKey('srv-1', 'notes')]).toBeUndefined();
    expect(screen.getByTestId('lpb-card-bm-notes').querySelector('[data-state="unknown"]')).not.toBeNull();
  });
});
