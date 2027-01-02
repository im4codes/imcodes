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
    getExpectedUserId: () => 'user-1',
    subscribeAuthIdentityChange: () => () => {},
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
  vi.clearAllMocks();
  vi.useRealTimers();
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

  it('maintains exact miniApps key parity (67 keys) and 4 MB backup copy across all 7 locales', () => {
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
    expect(expected.length).toBe(67);
    for (const loc of ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko']) {
      const json = JSON.parse(readFileSync(resolve(localesDir, `${loc}.json`), 'utf8')) as { miniApps?: { error?: { backupTooLarge?: string } } & Record<string, unknown> };
      expect(json.miniApps, `${loc} missing miniApps`).toBeDefined();
      expect(flatten(json.miniApps!), `${loc} key mismatch`).toEqual(expected);
      expect(json.miniApps?.error?.backupTooLarge ?? '').toMatch(/4\s*(MB|МБ)/);
    }
  });
});
