/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { render, fireEvent, screen, waitFor } from '@testing-library/preact';
import { describe, expect, it, vi } from 'vitest';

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
  }),
}));

import type { LocalPreviewBookmark } from '@shared/local-preview-bookmarks.js';
import { MINI_APPS_MANIFEST_VERSION, type MiniAppRecord, type MiniAppState } from '@shared/mini-apps.js';
import { miniAppPortKey, miniAppRecordKey } from '../src/api/mini-apps.js';
import { LocalPreviewBookmarksView } from '../src/components/LocalPreviewBookmarksView.js';
import {
  MiniAppManageDrawer,
  formatMiniAppUptime,
} from '../src/components/mini-apps/MiniAppManageDrawer.js';

function makeRecord(id: string, name: string, port: number, state: MiniAppState): MiniAppRecord {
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
      port: state === 'stopped' ? port : port,
      url: `http://127.0.0.1:${port}`,
      startedAt: state === 'stopped' ? null : Date.now() - 125_000,
      lastHealthyAt: state === 'healthy' ? Date.now() : null,
      lastExitCode: state === 'crash_loop_backoff' ? 1 : null,
      lastExitSignal: null,
      lastError: state === 'crash_loop_backoff' ? 'EADDRINUSE' : null,
      restartCountInWindow: state === 'crash_loop_backoff' ? 5 : 0,
      nextRetryAt: null,
      crashLogTail: state === 'crash_loop_backoff' ? ['Fatal: port in use'] : [],
    },
  };
}

function makeBookmark(id: string, title: string, port: number, managedAppId?: string): LocalPreviewBookmark {
  return {
    id,
    title,
    serverId: 'srv-1',
    port,
    path: '/',
    pinned: false,
    createdAt: 1,
    updatedAt: 1,
    ...(managedAppId ? { managedAppId } : {}),
  };
}

function wrap(node: preact.ComponentChildren) {
  return <>{node}</>;
}

describe('mini-apps UI components', () => {
  it('keeps unmanaged bookmarks unchanged and shows live status badges + Manage button on managed and port-matched bookmarks', () => {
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
    ];

    render(wrap(
      <LocalPreviewBookmarksView
        bookmarks={bookmarks}
        servers={[{ id: 'srv-1', name: 'Local Mac', online: true }]}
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
        }}
        miniAppsByPortKey={{
          [miniAppPortKey('srv-1', 18405)]: recPortFallback,
        }}
        onManageMiniApp={onManage}
      />,
    ));

    // Unmanaged bookmark has NO status badge and NO manage button.
    const unmanagedCard = screen.getByTestId('lpb-card-bm-unmanaged');
    expect(unmanagedCard.querySelector('[data-testid="ma-status-badge"]')).toBeNull();
    expect(unmanagedCard.querySelector('[data-testid="lpb-manage-bm-unmanaged"]')).toBeNull();

    // Managed & port-matched bookmarks display live state badges.
    expect(screen.getByTestId('lpb-card-bm-healthy').querySelector('[data-state="healthy"]')).not.toBeNull();
    expect(screen.getByTestId('lpb-card-bm-starting').querySelector('[data-state="starting"]')).not.toBeNull();
    expect(screen.getByTestId('lpb-card-bm-stopped').querySelector('[data-state="stopped"]')).not.toBeNull();
    expect(screen.getByTestId('lpb-card-bm-crash').querySelector('[data-state="crash_loop_backoff"]')).not.toBeNull();
    expect(screen.getByTestId('lpb-card-bm-port').querySelector('[data-state="unhealthy"]')).not.toBeNull();

    fireEvent.click(screen.getByTestId('lpb-manage-bm-port'));
    expect(onManage).toHaveBeenCalledWith(bookmarks[5], 'fallback', recPortFallback);
  });

  it('supports overview lifecycle actions, inline uninstall with keepBookmark, logs, and AI schema tabs', async () => {
    const rec = makeRecord('broken', 'Broken App', 18404, 'crash_loop_backoff');
    const onStop = vi.fn(async () => ({ ...rec.runtime, state: 'stopped' as const }));
    const onRestart = vi.fn(async () => ({ ...rec.runtime, state: 'healthy' as const }));
    const onUninstall = vi.fn(async () => true);
    const onExportBackup = vi.fn(async () => ({ filename: 'broken-backup.tar.gz', sizeBytes: 2048 }));
    const onLoadLogs = vi.fn(async () => ({
      appId: 'broken',
      lines: ['booting...', 'Fatal: port in use'],
      truncated: true,
      totalLines: 2,
    }));
    const onLoadSchema = vi.fn(async () => ({
      appId: 'broken',
      available: true,
      statusCode: 200,
      schema: { name: 'broken', endpoints: ['/api/health'] },
    }));

    render(wrap(
      <MiniAppManageDrawer
        open
        serverId="srv-1"
        serverName="Host 1"
        appId="broken"
        record={rec}
        busyAction={null}
        error={null}
        onClose={() => {}}
        onRefresh={async () => {}}
        onStart={async () => null}
        onStop={onStop}
        onRestart={onRestart}
        onExportBackup={onExportBackup}
        onUninstall={onUninstall}
        onLoadLogs={onLoadLogs}
        onLoadSchema={onLoadSchema}
        onClearError={() => {}}
      />,
    ));

    expect(screen.getByTestId('ma-last-error').textContent).toContain('EADDRINUSE');
    expect(screen.getByTestId('ma-crash-log').textContent).toContain('Fatal: port in use');

    fireEvent.click(screen.getByTestId('ma-action-stop'));
    expect(onStop).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('ma-action-restart'));
    expect(onRestart).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('ma-action-backup'));
    await waitFor(() => expect(screen.getByTestId('ma-backup-notice').textContent).toContain('broken-backup.tar.gz'));

    // Switch to Logs tab.
    fireEvent.click(screen.getByTestId('ma-tab-logs'));
    await waitFor(() => expect(screen.getByTestId('ma-logs-viewer').textContent).toContain('booting...'));

    // Switch to Schema tab.
    fireEvent.click(screen.getByTestId('ma-tab-schema'));
    await waitFor(() => expect(screen.getByTestId('ma-schema-viewer').textContent).toContain('/api/health'));

    // Return to Overview and confirm uninstall with keepBookmark checked.
    fireEvent.click(screen.getByTestId('ma-tab-overview'));
    fireEvent.click(screen.getByTestId('ma-action-uninstall'));
    fireEvent.click(screen.getByTestId('ma-keep-bookmark-checkbox'));
    fireEvent.click(screen.getByTestId('ma-confirm-uninstall-btn'));
    await waitFor(() => expect(onUninstall).toHaveBeenCalledWith(true));
  });

  it('formats uptime compactly with leading zero units omitted', () => {
    const now = 1_700_000_000_000;
    expect(formatMiniAppUptime(null, now)).toBe('—');
    expect(formatMiniAppUptime(now - 5_000, now)).toBe('5s');
    expect(formatMiniAppUptime(now - 125_000, now)).toBe('2m 5s');
    expect(formatMiniAppUptime(now - 3_725_000, now)).toBe('1h 2m 5s');
  });

  it('maintains exact miniApps key parity across all 7 locales', () => {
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
    for (const loc of ['zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko']) {
      const json = JSON.parse(readFileSync(resolve(localesDir, `${loc}.json`), 'utf8')) as { miniApps?: Record<string, unknown> };
      expect(json.miniApps, `${loc} missing miniApps`).toBeDefined();
      expect(flatten(json.miniApps!), `${loc} key mismatch`).toEqual(expected);
    }
  });
});
