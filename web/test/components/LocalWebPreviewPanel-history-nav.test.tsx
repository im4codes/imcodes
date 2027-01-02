/**
 * @vitest-environment jsdom
 *
 * Local Web Preview back/forward buttons.
 *
 * These drive the PREVIEW IFRAME's own session history (`contentWindow.history`)
 * rather than an app-level stack of the addresses this panel opened, because the
 * user also navigates by clicking links *inside* the preview — an app-level
 * stack would silently skip those and behave unlike a browser.
 *
 * That only works while the proxy URL is same-origin, which it is: nothing ever
 * calls `configure()`, so `getApiBaseUrl()` falls back to
 * `window.location.origin`. If a future change wires the buttons to something
 * else (or drops the ref), these tests fail.
 */
import { h } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, cleanup, fireEvent, waitFor } from '@testing-library/preact';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
}));

vi.mock('../../src/native.js', () => ({ isNative: () => false }));

vi.mock('../../src/local-tcp-tunnel.js', () => ({
  isLocalTcpTunnelSupported: () => true,
  openLocalTcpTunnel: vi.fn(async () => ({ tunnelId: 'tun-nav-1', localPort: 45111, transport: 'pc-app' })),
  closeLocalTcpTunnel: vi.fn(async () => {}),
  navigateLocalTcpTunnel: vi.fn(async () => false),
  subscribeLocalTcpTunnelClosed: vi.fn(() => () => {}),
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
  apiFetch: vi.fn(async () => ({ ok: true, bookmarks: [], revision: 0 })),
  getExpectedUserId: () => 'test-user',
  subscribeAuthIdentityChange: () => () => {},
  onUserPrefChanged: () => () => {},
  requestLocalTcpTunnelTicket: vi.fn(async () => ({
    ok: true,
    ticket: 't-nav-1',
    serverId: 's1',
    port: 3000,
    wsPath: '/api/server/s1/tcp-tunnel',
    expiresAt: 1_900_000_000_000,
  })),
  buildLocalTcpTunnelWsUrl: (wsPath: string, ticket: string) => `wss://app.im.codes${wsPath}?ticket=${ticket}`,
  normalizeLocalWebPreviewPath: (p: string) => (p && p.startsWith('/') ? p : `/${p || ''}`),
}));

const { LocalWebPreviewPanel } = await import('../../src/components/LocalWebPreviewPanel.js');

describe('LocalWebPreviewPanel back/forward navigation', () => {
  beforeEach(() => { localStorage.clear(); });
  afterEach(() => { cleanup(); vi.clearAllMocks(); });

  async function renderWithPreview() {
    const utils = render(h(LocalWebPreviewPanel, { serverId: 's1', port: '3000', path: '/' }));
    // The panel auto-opens once it has a port; wait for the iframe to mount.
    const iframe = await waitFor(() => {
      const el = document.querySelector('iframe');
      if (!el) throw new Error('iframe not mounted');
      return el as HTMLIFrameElement;
    }, { timeout: 3000 });

    // jsdom gives the frame a real contentWindow but navigating it is a no-op,
    // so spy on `history.go` to observe exactly what the buttons request.
    const go = vi.fn();
    Object.defineProperty(iframe, 'contentWindow', {
      configurable: true,
      get: () => ({ history: { go } }),
    });
    return { ...utils, iframe, go };
  }

  function iconButton(label: string): HTMLButtonElement {
    const el = document.querySelector(`button[aria-label="${label}"]`);
    if (!el) throw new Error(`no button labelled ${label}`);
    return el as HTMLButtonElement;
  }

  it('drives the preview iframe history back and forward', async () => {
    const { go } = await renderWithPreview();

    fireEvent.click(iconButton('localWebPreview.back'));
    await waitFor(() => expect(go).toHaveBeenCalledWith(-1));

    fireEvent.click(iconButton('localWebPreview.forward'));
    await waitFor(() => expect(go).toHaveBeenCalledWith(1));
    expect(go).toHaveBeenCalledTimes(2);
  });

  it('renders the controls as icons only, with no text label', async () => {
    await renderWithPreview();
    for (const label of ['localWebPreview.back', 'localWebPreview.forward']) {
      // Arrow glyph only — any word-character would mean a text label crept in.
      expect(iconButton(label).textContent?.trim()).toMatch(/^[←→]$/);
    }
  });

  it('delegates cross-origin back/forward to host navigateLocalTcpTunnel when available without touching contentWindow', async () => {
    const tunnelMod = await import('../../src/local-tcp-tunnel.js');
    vi.mocked(tunnelMod.navigateLocalTcpTunnel).mockResolvedValue(true);
    const { iframe } = await renderWithPreview();
    const getterSpy = vi.fn(() => { throw new DOMException('blocked a frame', 'SecurityError'); });
    Object.defineProperty(iframe, 'contentWindow', { configurable: true, get: getterSpy });

    fireEvent.click(iconButton('localWebPreview.back'));
    await waitFor(() => {
      expect(tunnelMod.navigateLocalTcpTunnel).toHaveBeenCalledWith({
        tunnelId: 'tun-nav-1',
        transport: 'pc-app',
        delta: -1,
      });
    });
    expect(getterSpy).not.toHaveBeenCalled();
  });

  it('survives a cross-origin frame instead of throwing out of the click handler', async () => {
    const tunnelMod = await import('../../src/local-tcp-tunnel.js');
    vi.mocked(tunnelMod.navigateLocalTcpTunnel).mockResolvedValue(false);
    const { iframe } = await renderWithPreview();
    Object.defineProperty(iframe, 'contentWindow', {
      configurable: true,
      get: () => { throw new DOMException('blocked a frame', 'SecurityError'); },
    });
    expect(() => fireEvent.click(iconButton('localWebPreview.back'))).not.toThrow();
  });
});
