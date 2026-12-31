/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import fs from 'node:fs';
import path from 'node:path';
import {
  LOCAL_PREVIEW_BOOKMARKS_PREF_KEY,
  type LocalPreviewBookmark,
} from '@shared/local-preview-bookmarks.js';

const prefListeners = new Set<(key: string, value: unknown) => void>();
let activeUserId = 'user-a';

const apiMocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  requestLocalTcpTunnelTicket: vi.fn(),
  openLocalTcpTunnel: vi.fn(),
  closeLocalTcpTunnel: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('../../src/native.js', () => ({ isNative: () => false }));

vi.mock('../../src/local-tcp-tunnel.js', () => ({
  isLocalTcpTunnelSupported: () => true,
  openLocalTcpTunnel: (...args: unknown[]) => apiMocks.openLocalTcpTunnel(...args),
  closeLocalTcpTunnel: (...args: unknown[]) => apiMocks.closeLocalTcpTunnel(...args),
  navigateLocalTcpTunnel: async () => false,
  subscribeLocalTcpTunnelClosed: () => () => {},
}));

vi.mock('../../src/api.js', () => ({
  apiFetch: (...args: unknown[]) => apiMocks.apiFetch(...args),
  getExpectedUserId: () => activeUserId,
  onUserPrefChanged: (cb: (key: string, value: unknown) => void) => {
    prefListeners.add(cb);
    return () => prefListeners.delete(cb);
  },
  requestLocalTcpTunnelTicket: (...args: unknown[]) => apiMocks.requestLocalTcpTunnelTicket(...args),
  buildLocalTcpTunnelWsUrl: (wsPath: string, ticket: string) => `wss://app.im.codes${wsPath}?ticket=${ticket}`,
  normalizeLocalWebPreviewPath: (p: string) => (p && p.startsWith('/') ? p : `/${p || ''}`),
}));

import { LocalWebPreviewPanel } from '../../src/components/LocalWebPreviewPanel.js';

const SAMPLE_BOOKMARKS: LocalPreviewBookmark[] = [
  {
    id: 'bm-remote',
    title: 'Grafana',
    serverId: 'srv-remote',
    serverNameSnapshot: 'Prod Mini',
    port: 3001,
    path: '/dash',
    pinned: true,
    createdAt: 100,
    updatedAt: 200,
  },
  {
    id: 'bm-local',
    title: 'Storybook',
    serverId: 'srv-local',
    serverNameSnapshot: 'Dev Mac',
    port: 6006,
    path: '/',
    pinned: false,
    createdAt: 90,
    updatedAt: 150,
  },
];

describe('LocalPreviewBookmarks & Mobile zero-blank preview panel', () => {
  beforeEach(() => {
    localStorage.clear();
    prefListeners.clear();
    activeUserId = 'user-a';
    vi.clearAllMocks();
    apiMocks.apiFetch.mockImplementation(async (reqPath: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        const created: LocalPreviewBookmark = {
          id: String(body.id ?? 'bm-created'),
          title: String(body.title ?? `:${body.port}`),
          serverId: String(body.serverId),
          serverNameSnapshot: String(body.serverId),
          port: Number(body.port),
          path: String(body.path ?? '/'),
          pinned: Boolean(body.pinned),
          createdAt: 1,
          updatedAt: 300,
        };
        return { ok: true, bookmark: created, bookmarks: [created, ...SAMPLE_BOOKMARKS], revision: 5 };
      }
      if (init?.method === 'DELETE') {
        return { ok: true, deleted: true, bookmarks: [SAMPLE_BOOKMARKS[1]!], revision: 6 };
      }
      if (String(reqPath).includes('/api/local-preview-bookmarks')) {
        return { ok: true, bookmarks: SAMPLE_BOOKMARKS, revision: 2 };
      }
      return { ok: true };
    });
    apiMocks.requestLocalTcpTunnelTicket.mockImplementation(async (srvId: string, port: number) => ({
      ok: true,
      ticket: `tok-${srvId}-${port}`,
      serverId: srvId,
      port,
      wsPath: `/api/server/${srvId}/tcp-tunnel`,
      expiresAt: Date.now() + 60_000,
    }));
    apiMocks.openLocalTcpTunnel.mockResolvedValue({ tunnelId: 'tun-bm-1', localPort: 46123, transport: 'pc-app' });
    apiMocks.closeLocalTcpTunnel.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
  });

  it('lands on Bookmarks Home when port is empty even if stale MRU history exists, renders unified mobile bar, and launches cross-server bookmark without tearing down on chat switch', async () => {
    localStorage.setItem('imcodes_local_preview_port_history', JSON.stringify(['9999']));
    const onClosePanel = vi.fn();

    const { findByTestId, getByTestId, queryByTestId, rerender } = render(
      <LocalWebPreviewPanel
        serverId="srv-local"
        servers={[
          { id: 'srv-local', name: 'Dev Mac', online: true },
          { id: 'srv-remote', name: 'Prod Mini', online: true },
        ]}
        port=""
        path="/"
        isMobile
        onClosePanel={onClosePanel}
      />,
    );

    // Unified 38px mobile Home bar visible, zero auto-open to stale port 9999!
    await findByTestId('lpb-mobile-home-bar');
    await findByTestId('lpb-card-bm-remote');
    expect(apiMocks.requestLocalTcpTunnelTicket).not.toHaveBeenCalled();

    // Filter pill switches to current server only.
    fireEvent.click(getByTestId('lpb-filter-current'));
    expect(queryByTestId('lpb-card-bm-remote')).toBeNull();
    expect(getByTestId('lpb-card-bm-local')).toBeTruthy();
    fireEvent.click(getByTestId('lpb-filter-all'));
    expect(getByTestId('lpb-card-bm-remote')).toBeTruthy();

    // Launch cross-server bookmark (srv-remote:3001/dash) in 1 tap.
    fireEvent.click(getByTestId('lpb-launch-bm-remote'));
    await findByTestId('lpb-mobile-preview-bar');
    await waitFor(() => {
      expect(apiMocks.requestLocalTcpTunnelTicket).toHaveBeenCalledWith('srv-remote', 3001);
    });
    expect(getByTestId('lpb-star-btn').className).toContain('is-starred');

    // Switching chat selectedServerId MUST NOT tear down the live cross-server preview!
    rerender(
      <LocalWebPreviewPanel
        serverId="srv-third"
        servers={[
          { id: 'srv-local', name: 'Dev Mac', online: true },
          { id: 'srv-remote', name: 'Prod Mini', online: true },
          { id: 'srv-third', name: 'Third Host', online: true },
        ]}
        port=""
        path="/"
        isMobile
        onClosePanel={onClosePanel}
      />,
    );
    expect(apiMocks.closeLocalTcpTunnel).not.toHaveBeenCalled();
    expect(getByTestId('lpb-mobile-preview-bar')).toBeTruthy();

    // Tapping title toggles compact address popover; close panel calls onClosePanel.
    fireEvent.click(getByTestId('lpb-address-toggle-btn'));
    expect(getByTestId('lpb-address-popover')).toBeTruthy();
    fireEvent.click(getByTestId('lpb-close-panel-btn'));
    expect(onClosePanel).toHaveBeenCalledTimes(1);
  });

  it('applies live user_pref.changed updates (monotonic revision) and isolates local cache per account', async () => {
    const { findByTestId, queryByTestId } = render(
      <LocalWebPreviewPanel
        serverId="srv-local"
        servers={[{ id: 'srv-local', name: 'Dev Mac', online: true }]}
        port=""
        path="/"
        isMobile
      />,
    );
    await findByTestId('lpb-card-bm-remote');

    // Push a newer revision (3) adding an AI-saved bookmark.
    const aiBookmark: LocalPreviewBookmark = {
      id: 'bm-ai',
      title: 'AI Tool',
      serverId: 'srv-local',
      serverNameSnapshot: 'Dev Mac',
      port: 7777,
      path: '/ui',
      pinned: true,
      createdAt: 500,
      updatedAt: 500,
    };
    for (const cb of prefListeners) {
      cb(LOCAL_PREVIEW_BOOKMARKS_PREF_KEY, { version: 1, revision: 3, items: [aiBookmark] });
    }
    await findByTestId('lpb-card-bm-ai');

    // Stale lower revision (2) must be ignored.
    for (const cb of prefListeners) {
      cb(LOCAL_PREVIEW_BOOKMARKS_PREF_KEY, { version: 1, revision: 2, items: SAMPLE_BOOKMARKS });
    }
    await waitFor(() => {
      expect(queryByTestId('lpb-card-bm-ai')).toBeTruthy();
    });

    // Account cache key is scoped to active user id.
    expect(localStorage.getItem('imcodes_local_preview_bookmarks_v1:user-a')).toContain('bm-ai');
    expect(localStorage.getItem('imcodes_local_preview_bookmarks_v1:user-b')).toBeNull();
  });

  it('keeps all 7 locale files in exact key parity for localWebPreview.bookmarks', () => {
    const localesDir = path.resolve(process.cwd(), 'src/i18n/locales');
    const locales = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'];
    const enJson = JSON.parse(fs.readFileSync(path.join(localesDir, 'en.json'), 'utf8')) as {
      localWebPreview?: { bookmarks?: Record<string, string> };
    };
    const expectedKeys = Object.keys(enJson.localWebPreview?.bookmarks ?? {}).sort();
    expect(expectedKeys.length).toBeGreaterThanOrEqual(15);
    for (const locale of locales) {
      const json = JSON.parse(fs.readFileSync(path.join(localesDir, `${locale}.json`), 'utf8')) as {
        localWebPreview?: { bookmarks?: Record<string, string> };
      };
      expect(Object.keys(json.localWebPreview?.bookmarks ?? {}).sort()).toEqual(expectedKeys);
    }
  });
});
