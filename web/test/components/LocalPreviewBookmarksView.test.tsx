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
let tunnelSupportedMock = true;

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
  isLocalTcpTunnelSupported: () => tunnelSupportedMock,
  openLocalTcpTunnel: (...args: unknown[]) => apiMocks.openLocalTcpTunnel(...args),
  closeLocalTcpTunnel: (...args: unknown[]) => apiMocks.closeLocalTcpTunnel(...args),
  navigateLocalTcpTunnel: async () => false,
  subscribeLocalTcpTunnelClosed: () => () => {},
}));

vi.mock('../../src/api.js', () => ({
  ApiError: class ApiError extends Error {
    status: number;
    body: string;
    constructor(status: number, body: string) {
      super(`API ${status}: ${body}`);
      this.status = status;
      this.body = body;
    }
  },
  apiFetch: (...args: unknown[]) => apiMocks.apiFetch(...args),
  getExpectedUserId: () => activeUserId,
  subscribeAuthIdentityChange: () => () => {},
  onUserPrefChanged: (cb: (key: string, value: unknown) => void) => {
    prefListeners.add(cb);
    return () => prefListeners.delete(cb);
  },
  requestLocalTcpTunnelTicket: (...args: unknown[]) => apiMocks.requestLocalTcpTunnelTicket(...args),
  buildLocalTcpTunnelWsUrl: (wsPath: string, ticket: string) => `wss://app.im.codes${wsPath}?ticket=${ticket}`,
  normalizeLocalWebPreviewPath: (p: string) => (p && p.startsWith('/') ? p : `/${p || ''}`),
}));

import { ApiError } from '../../src/api.js';
import { FloatingPanel } from '../../src/components/FloatingPanel.js';
import { LocalWebPreviewPanel } from '../../src/components/LocalWebPreviewPanel.js';
import { getPanelType } from '../../src/components/PinnedPanelRegistry.js';
import { LOCAL_WEB_PREVIEW_PANEL_TYPE } from '../../src/components/pinnedPanelTypes.js';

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
    tunnelSupportedMock = true;
    vi.clearAllMocks();
    apiMocks.apiFetch.mockImplementation(async (reqPath: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body)) as { pinned: boolean };
        const id = decodeURIComponent(String(reqPath).split('/').pop() ?? '');
        const existing = SAMPLE_BOOKMARKS.find((b) => b.id === id) ?? SAMPLE_BOOKMARKS[0]!;
        const updated: LocalPreviewBookmark = { ...existing, pinned: body.pinned, updatedAt: existing.updatedAt + 1 };
        return {
          ok: true,
          bookmark: updated,
          bookmarks: SAMPLE_BOOKMARKS.map((b) => (b.id === id ? updated : b)),
          revision: 4,
        };
      }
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

  it('uses PATCH for pin toggle, clears cache on account switch/logout, and ignores late responses from departed account', async () => {
    let resolveLateA!: (v: unknown) => void;
    apiMocks.apiFetch.mockImplementationOnce(async () => ({ ok: true, bookmarks: SAMPLE_BOOKMARKS, revision: 2 }))
      .mockImplementationOnce(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'PATCH') {
          return {
            ok: true,
            bookmark: { ...SAMPLE_BOOKMARKS[1]!, pinned: true, updatedAt: 400 },
            bookmarks: [{ ...SAMPLE_BOOKMARKS[1]!, pinned: true, updatedAt: 400 }, SAMPLE_BOOKMARKS[0]!],
            revision: 3,
          };
        }
        return new Promise((resolve) => { resolveLateA = resolve; });
      })
      .mockImplementationOnce(async () => new Promise((resolve) => { resolveLateA = resolve; }))
      .mockImplementationOnce(async () => ({ ok: true, bookmarks: [], revision: 1 }));

    const { findByTestId, getByTestId, queryByTestId } = render(
      <LocalWebPreviewPanel
        serverId="srv-local"
        servers={[{ id: 'srv-local', name: 'Dev Mac', online: true }]}
        port=""
        path="/"
        isMobile
      />,
    );
    await findByTestId('lpb-card-bm-local');

    // Pin toggle must call PATCH (never full-snapshot POST).
    fireEvent.click(getByTestId('lpb-pin-bm-local'));
    await waitFor(() => {
      expect(apiMocks.apiFetch).toHaveBeenCalledWith(
        '/api/local-preview-bookmarks/bm-local',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ pinned: true }) }),
      );
    });
    expect(localStorage.getItem('imcodes_local_preview_bookmarks_v1:user-a')).toContain('bm-local');

    // Trigger an in-flight refresh for user-a, then switch to user-b.
    const refreshPromise = apiMocks.apiFetch('/api/local-preview-bookmarks');
    void refreshPromise;
    activeUserId = 'user-b';
    window.dispatchEvent(new CustomEvent('imcodes:account-changed', { detail: { userId: 'user-b' } }));

    await waitFor(() => {
      expect(localStorage.getItem('imcodes_local_preview_bookmarks_v1:user-a')).toBeNull();
      expect(queryByTestId('lpb-card-bm-local')).toBeNull();
    });

    // Late user-a response resolves after switch -> must NOT leak into user-b.
    resolveLateA?.({ ok: true, bookmarks: SAMPLE_BOOKMARKS, revision: 99 });
    await Promise.resolve();
    expect(queryByTestId('lpb-card-bm-local')).toBeNull();

    // Logout wipes remaining cache.
    activeUserId = '';
    window.dispatchEvent(new CustomEvent('imcodes:account-changed', { detail: { userId: null } }));
    await waitFor(() => {
      expect(localStorage.getItem('imcodes_local_preview_bookmarks_v1:user-b')).toBeNull();
    });
  });

  it('tracks committed targetPath for star/editor (ignores uncommitted draft), shows localized save failure inside modal, and rebinds only on explicit launchToken', async () => {
    const { findByTestId, getByTestId, rerender } = render(
      <LocalWebPreviewPanel
        serverId="srv-local"
        launchServerId="srv-remote"
        servers={[
          { id: 'srv-local', name: 'Dev Mac', online: true },
          { id: 'srv-remote', name: 'Prod Mini', online: true },
        ]}
        port=""
        path="/"
        launchToken={0}
        isMobile
      />,
    );
    await findByTestId('lpb-card-bm-remote');
    fireEvent.click(getByTestId('lpb-launch-bm-remote'));
    await findByTestId('lpb-mobile-preview-bar');
    expect(getByTestId('lpb-star-btn').className).toContain('is-starred');

    // Edit path draft without submitting -> star MUST stay matched to committed /dash.
    fireEvent.click(getByTestId('lpb-address-toggle-btn'));
    const popover = await findByTestId('lpb-address-popover');
    const pathInput = popover.querySelectorAll('input')[1] as HTMLInputElement;
    fireEvent.input(pathInput, { currentTarget: { value: '/uncommitted-draft' }, target: { value: '/uncommitted-draft' } });
    expect(getByTestId('lpb-star-btn').className).toContain('is-starred');

    // Opening star editor shows committed /dash, NOT /uncommitted-draft.
    fireEvent.click(getByTestId('lpb-star-btn'));
    await findByTestId('lpb-editor-modal');
    expect((getByTestId('lpb-path-input') as HTMLInputElement).value).toBe('/dash');

    // Simulate backend 409 conflict with raw message -> modal stays open and displays localized error key.
    apiMocks.apiFetch.mockRejectedValueOnce(new ApiError(409, 'raw backend conflict detail'));
    fireEvent.click(getByTestId('lpb-save-btn'));
    const errEl = await findByTestId('lpb-form-error');
    expect(errEl.textContent).toBe('localWebPreview.bookmarks.errorConflict');
    expect(errEl.textContent).not.toContain('raw backend');
    expect(getByTestId('lpb-editor-modal')).toBeTruthy();

    // Explicit launchToken with launchServerId rebinds and opens srv-local once.
    rerender(
      <LocalWebPreviewPanel
        serverId="srv-local"
        launchServerId="srv-local"
        servers={[
          { id: 'srv-local', name: 'Dev Mac', online: true },
          { id: 'srv-remote', name: 'Prod Mini', online: true },
        ]}
        port="4000"
        path="/new"
        launchToken={1}
        isMobile
      />,
    );
    await waitFor(() => {
      expect(apiMocks.requestLocalTcpTunnelTicket).toHaveBeenCalledTimes(2);
      expect(apiMocks.requestLocalTcpTunnelTicket).toHaveBeenLastCalledWith('srv-local', 4000);
    });
  });

  it('honors FloatingPanel isMobile prop even when userAgent has no mobile token', () => {
    const origUA = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)', configurable: true });
    try {
      const { getByTestId } = render(
        <FloatingPanel
          id="local-web-preview:test"
          className="local-preview-floating-panel"
          title="Preview"
          onClose={() => {}}
          isMobile
          hideTitleBar
        >
          <div data-testid="inner-child">Hello</div>
        </FloatingPanel>,
      );
      const panel = getByTestId('floating-panel-local-web-preview:test');
      expect(panel.className).toContain('is-mobile');
      expect(panel.querySelector('.floating-panel-safe-area')).toBeTruthy();
      expect(panel.querySelector('.floating-panel-titlebar')).toBeNull();
    } finally {
      Object.defineProperty(navigator, 'userAgent', { value: origUA, configurable: true });
    }
  });

  it('keeps sidebar-pinned preview mounted on chat server A when launching a cross-server bookmark B', async () => {
    const def = getPanelType(LOCAL_WEB_PREVIEW_PANEL_TYPE);
    expect(def).toBeTruthy();
    let panel = {
      id: 'localwebpreview:srv-local::/',
      type: LOCAL_WEB_PREVIEW_PANEL_TYPE,
      props: { serverId: 'srv-local', port: '', path: '/' } as Record<string, unknown>,
    };
    const isPinnedForChatServer = (p: typeof panel, chatServerId: string) => p.props?.serverId === chatServerId;
    let rerenderHost: (() => void) | null = null;

    const Host = () => {
      const visible = isPinnedForChatServer(panel, 'srv-local');
      if (!visible) return <div data-testid="pinned-unmounted" />;
      return (
        <div data-testid="pinned-mounted">
          {def!.render(panel as never, {
            serverId: 'srv-local',
            servers: [
              { id: 'srv-local', name: 'Dev Mac', online: true },
              { id: 'srv-remote', name: 'Prod Mini', online: true },
            ],
            t: (key: string) => key,
            updatePanelProps: (_id, nextProps) => {
              if (JSON.stringify(nextProps) === JSON.stringify(panel.props)) return;
              panel = { ...panel, props: nextProps };
              rerenderHost?.();
            },
          } as never)}
        </div>
      );
    };

    const { findByTestId, getByTestId, queryByTestId, rerender } = render(<Host />);
    rerenderHost = () => rerender(<Host />);
    await findByTestId('lpb-card-bm-remote');
    fireEvent.click(getByTestId('lpb-launch-bm-remote'));

    await waitFor(() => {
      expect(apiMocks.requestLocalTcpTunnelTicket).toHaveBeenCalledWith('srv-remote', 3001);
    });
    expect(queryByTestId('pinned-unmounted')).toBeNull();
    expect(getByTestId('pinned-mounted')).toBeTruthy();
    expect(panel.props.serverId).toBe('srv-local');
    expect(panel.props.targetServerId).toBe('srv-remote');
    expect(panel.props.port).toBe('3001');
    expect(panel.props.path).toBe('/dash');
  });

  it('keeps all 7 locale files in exact key parity for localWebPreview.bookmarks', () => {
    const localesDir = path.resolve(__dirname, '../../src/i18n/locales');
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

  it('mounts local-web-preview-retire-host outside <main> / desktop-workspace-bounds in app.tsx and aligns safe-area & modal CSS', () => {
    const appSource = fs.readFileSync(path.resolve(__dirname, '../../src/app.tsx'), 'utf8');
    const boundsIdx = appSource.indexOf('data-testid="desktop-workspace-bounds"');
    const mainCloseIdx = appSource.indexOf('</main>', boundsIdx);
    const previewHostIdx = appSource.indexOf('testId="local-web-preview-retire-host"');
    const cloudDocsHostIdx = appSource.indexOf('testId="cloud-docs-retire-host"');
    expect(boundsIdx).toBeGreaterThan(-1);
    expect(mainCloseIdx).toBeGreaterThan(boundsIdx);
    expect(previewHostIdx).toBeGreaterThan(mainCloseIdx);
    expect(cloudDocsHostIdx).toBeGreaterThan(mainCloseIdx);

    const darkCss = fs.readFileSync(path.resolve(__dirname, '../../src/styles/34-local-preview-bookmarks.css'), 'utf8');
    const darkCssNoComments = darkCss.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(darkCssNoComments).toContain('.layout .floating-panel.is-mobile.local-preview-floating-panel .floating-panel-safe-area');
    expect(darkCssNoComments).toContain('var(--chrome-panel-2, #181c22) !important');
    expect(darkCssNoComments).toContain('z-index: 10050;');
    expect(darkCssNoComments).toContain('max(16px, var(--sat, 0px))');
    expect(darkCssNoComments).not.toMatch(/backdrop-filter\s*:\s*blur/i);

    const lightCss = fs.readFileSync(path.resolve(__dirname, '../../src/styles/light/25-local-preview-bookmarks.css'), 'utf8');
    expect(lightCss).toContain('.layout .floating-panel.is-mobile.local-preview-floating-panel .floating-panel-safe-area');
    expect(lightCss).toContain('#f1f5f9 !important');
  });

  it('handles empty->non-empty->empty transitions on mobile Home: ＋ creates bookmark, zero dead manual-connect toggle when empty', async () => {
    let store: LocalPreviewBookmark[] = [];
    let rev = 1;
    apiMocks.apiFetch.mockImplementation(async (reqPath: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        const created: LocalPreviewBookmark = {
          id: 'bm-first',
          title: String(body.title ?? `:${body.port}`),
          serverId: String(body.serverId),
          serverNameSnapshot: 'Dev Mac',
          port: Number(body.port),
          path: String(body.path ?? '/'),
          pinned: Boolean(body.pinned),
          createdAt: 10,
          updatedAt: 10,
        };
        store = [created];
        rev += 1;
        return { ok: true, bookmark: created, bookmarks: store, revision: rev };
      }
      if (init?.method === 'DELETE') {
        store = [];
        rev += 1;
        return { ok: true, deleted: true, bookmarks: store, revision: rev };
      }
      if (String(reqPath).includes('/api/local-preview-bookmarks')) {
        return { ok: true, bookmarks: store, revision: rev };
      }
      return { ok: true };
    });

    const { findByTestId, getByTestId, queryByTestId } = render(
      <LocalWebPreviewPanel
        serverId="srv-local"
        servers={[{ id: 'srv-local', name: 'Dev Mac', online: true }]}
        port=""
        path="/"
        isMobile
      />,
    );

    // Empty state: manual-connect strip is auto-shown, dead toggle is hidden.
    await findByTestId('lpb-empty');
    const connectBar = getByTestId('lpb-mobile-connect-bar');
    expect(connectBar).toBeTruthy();
    expect(queryByTestId('lpb-toggle-manual-connect')).toBeNull();

    // Draft port/path entered on Home pre-fill the create modal opened by ＋.
    const draftInputs = connectBar.querySelectorAll('input');
    fireEvent.input(draftInputs[0]!, { target: { value: '5173' }, currentTarget: { value: '5173' } });
    fireEvent.input(draftInputs[1]!, { target: { value: '/app' }, currentTarget: { value: '/app' } });

    // Tapping ＋ opens create modal pre-filled with current draft server/port/path.
    fireEvent.click(getByTestId('lpb-add-bookmark-btn'));
    await findByTestId('lpb-editor-modal');
    expect((getByTestId('lpb-server-select') as HTMLSelectElement).value).toBe('srv-local');
    expect((getByTestId('lpb-port-input') as HTMLInputElement).value).toBe('5173');
    expect((getByTestId('lpb-path-input') as HTMLInputElement).value).toBe('/app');

    fireEvent.input(getByTestId('lpb-title-input'), {
      target: { value: 'Vite App' },
      currentTarget: { value: 'Vite App' },
    });
    fireEvent.click(getByTestId('lpb-save-btn'));

    // Saved -> POST called, card visible, auto-shown strip collapses, toggle button appears.
    await waitFor(() => {
      expect(apiMocks.apiFetch).toHaveBeenCalledWith(
        '/api/local-preview-bookmarks',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            title: 'Vite App',
            serverId: 'srv-local',
            port: 5173,
            path: '/app',
            pinned: false,
          }),
        }),
      );
    });
    await findByTestId('lpb-card-bm-first');
    expect(queryByTestId('lpb-editor-modal')).toBeNull();
    expect(queryByTestId('lpb-mobile-connect-bar')).toBeNull();
    expect(getByTestId('lpb-toggle-manual-connect')).toBeTruthy();

    // Deleting the last bookmark returns cleanly to auto-shown connect strip without toggle button.
    fireEvent.click(getByTestId('lpb-del-bm-first'));
    fireEvent.click(await findByTestId('lpb-confirm-del-bm-first'));
    await findByTestId('lpb-empty');
    expect(getByTestId('lpb-mobile-connect-bar')).toBeTruthy();
    expect(queryByTestId('lpb-toggle-manual-connect')).toBeNull();
  });

  it('opens create modal via ＋ and toggles manual-connect strip independently on non-empty mobile Home', async () => {
    const { findByTestId, getByTestId, queryByTestId } = render(
      <LocalWebPreviewPanel
        serverId="srv-local"
        servers={[
          { id: 'srv-local', name: 'Dev Mac', online: true },
          { id: 'srv-remote', name: 'Prod Mini', online: true },
        ]}
        port=""
        path="/"
        isMobile
      />,
    );

    await findByTestId('lpb-card-bm-remote');
    expect(queryByTestId('lpb-mobile-connect-bar')).toBeNull();

    // Toggle button opens and closes manual-connect strip.
    fireEvent.click(getByTestId('lpb-toggle-manual-connect'));
    expect(getByTestId('lpb-mobile-connect-bar')).toBeTruthy();
    fireEvent.click(getByTestId('lpb-toggle-manual-connect'));
    expect(queryByTestId('lpb-mobile-connect-bar')).toBeNull();

    // ＋ button opens create modal (no id) even when bookmarks already exist.
    fireEvent.click(getByTestId('lpb-add-bookmark-btn'));
    await findByTestId('lpb-editor-modal');
    expect(queryByTestId('lpb-modal-delete-btn')).toBeNull();
    expect((getByTestId('lpb-title-input') as HTMLInputElement).value).toBe('');
  });

  it('supports creating bookmarks via ＋ in desktop native mode and plain browser mode (mobile & desktop) with zero tunnel calls', async () => {
    // 1. Desktop native mode (lands on Bookmarks Home when port is empty)
    const desktop = render(
      <LocalWebPreviewPanel
        serverId="srv-local"
        servers={[{ id: 'srv-local', name: 'Dev Mac', online: true }]}
        port=""
        path="/"
        isMobile={false}
      />,
    );
    await desktop.findByTestId('lpb-card-bm-remote');
    fireEvent.click(desktop.getByTestId('lpb-add-bookmark-btn'));
    await desktop.findByTestId('lpb-editor-modal');
    fireEvent.input(desktop.getByTestId('lpb-title-input'), {
      target: { value: 'Admin UI' },
      currentTarget: { value: 'Admin UI' },
    });
    fireEvent.input(desktop.getByTestId('lpb-port-input'), {
      target: { value: '8080' },
      currentTarget: { value: '8080' },
    });
    fireEvent.input(desktop.getByTestId('lpb-path-input'), {
      target: { value: '/admin' },
      currentTarget: { value: '/admin' },
    });
    fireEvent.click(desktop.getByTestId('lpb-save-btn'));
    await waitFor(() => {
      expect(apiMocks.apiFetch).toHaveBeenCalledWith(
        '/api/local-preview-bookmarks',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            title: 'Admin UI',
            serverId: 'srv-local',
            port: 8080,
            path: '/admin',
            pinned: false,
          }),
        }),
      );
    });
    expect(apiMocks.requestLocalTcpTunnelTicket).not.toHaveBeenCalled();
    desktop.unmount();

    // 2. Plain Web browser mode (!tunnelSupported) — mobile & desktop
    tunnelSupportedMock = false;
    for (const isMobile of [true, false]) {
      apiMocks.apiFetch.mockClear();
      apiMocks.requestLocalTcpTunnelTicket.mockClear();
      const view = render(
        <LocalWebPreviewPanel
          serverId="srv-local"
          servers={[{ id: 'srv-local', name: 'Dev Mac', online: true }]}
          port="3000"
          path="/"
          isMobile={isMobile}
        />,
      );
      await view.findByTestId('local-web-preview-app-required');
      fireEvent.click(view.getByTestId('lpb-add-bookmark-btn'));
      await view.findByTestId('lpb-editor-modal');
      fireEvent.input(view.getByTestId('lpb-title-input'), {
        target: { value: isMobile ? 'Browser Mobile' : 'Browser Desktop' },
        currentTarget: { value: isMobile ? 'Browser Mobile' : 'Browser Desktop' },
      });
      fireEvent.click(view.getByTestId('lpb-save-btn'));
      await waitFor(() => {
        expect(apiMocks.apiFetch).toHaveBeenCalledWith(
          '/api/local-preview-bookmarks',
          expect.objectContaining({
            method: 'POST',
            body: JSON.stringify({
              title: isMobile ? 'Browser Mobile' : 'Browser Desktop',
              serverId: 'srv-local',
              port: 3000,
              path: '/',
              pinned: false,
            }),
          }),
        );
      });
      expect(apiMocks.requestLocalTcpTunnelTicket).not.toHaveBeenCalled();
      view.unmount();
    }
  });
});
