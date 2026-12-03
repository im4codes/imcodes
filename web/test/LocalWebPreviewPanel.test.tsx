/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { h } from 'preact';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

describe('LocalWebPreviewPanel L4 tunnel & App gate', () => {
  beforeEach(() => {
    localStorage.clear();
    document.cookie = 'rcc_csrf=test-csrf';
    delete (window as unknown as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
    delete (globalThis as { Capacitor?: unknown }).Capacitor;
    vi.restoreAllMocks();
    vi.resetModules();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    delete (window as unknown as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
    delete (globalThis as { Capacitor?: unknown }).Capacitor;
    document.cookie = 'rcc_csrf=; Max-Age=0; path=/';
  });

  it('renders App-required screen in plain web browser with zero API calls', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const { LocalWebPreviewPanel } = await import('../src/components/LocalWebPreviewPanel.js');
    const { container, getByTestId } = render(
      h(LocalWebPreviewPanel as never, { serverId: 'srv-1', port: 3000, path: '/app' }),
    );

    expect(getByTestId('local-web-preview-app-required')).toBeTruthy();
    expect(container.textContent).toContain('localWebPreview.appRequiredTitle');
    expect(container.textContent).toContain('localWebPreview.downloadApp');
    expect(container.querySelector('iframe')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('opens loopback tunnel on PC App, renders 127.0.0.1 iframe, reuses on path refresh, and closes on Close & unmount', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ok: true,
          ticket: 't-pc-1',
          serverId: 'srv-1',
          port: 3000,
          wsPath: '/api/server/srv-1/tcp-tunnel',
          expiresAt: Date.now() + 60_000,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const openMock = vi.fn(async () => ({ tunnelId: 'tun-1', localPort: 45123 }));
    const closeMock = vi.fn(async () => true);
    (window as unknown as { __IMCODES_PC_APP__: unknown }).__IMCODES_PC_APP__ = {
      isElectron: true,
      localTunnel: {
        open: openMock,
        close: closeMock,
        closeAll: vi.fn(async () => true),
      },
    };

    const { configure } = await import('../src/api.js');
    configure('https://app.im.codes');
    const { LocalWebPreviewPanel } = await import('../src/components/LocalWebPreviewPanel.js');

    const { container, getByText, unmount } = render(
      h(LocalWebPreviewPanel as never, { serverId: 'srv-1', port: 3000, path: '/app' }),
    );

    await waitFor(() => {
      expect(openMock).toHaveBeenCalledTimes(1);
    });
    expect(openMock).toHaveBeenCalledWith({
      wsUrl: 'wss://app.im.codes/api/server/srv-1/tcp-tunnel?ticket=t-pc-1',
    });

    const iframe = container.querySelector('iframe') as HTMLIFrameElement;
    expect(iframe).toBeTruthy();
    expect(iframe.src).toBe('http://127.0.0.1:45123/app');
    expect(container.textContent).toContain('http://127.0.0.1:45123/app');

    // Refresh reuses open tunnel without re-calling ticket/open
    fireEvent.click(getByText('localWebPreview.refresh'));
    expect(openMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Close button closes tunnel
    fireEvent.click(getByText('localWebPreview.closePreview'));
    await waitFor(() => {
      expect(closeMock).toHaveBeenCalledWith({ tunnelId: 'tun-1' });
    });
    expect(container.querySelector('iframe')).toBeNull();

    // Opening again then unmounting also closes tunnel
    openMock.mockResolvedValueOnce({ tunnelId: 'tun-2', localPort: 45124 });
    fireEvent.click(getByText('localWebPreview.open'));
    await waitFor(() => {
      expect(openMock).toHaveBeenCalledTimes(2);
    });
    unmount();
    await waitFor(() => {
      expect(closeMock).toHaveBeenCalledWith({ tunnelId: 'tun-2' });
    });
  });

  it('supports Capacitor LocalTcpTunnel native mobile plugin contract', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ok: true,
          ticket: 't-cap-1',
          serverId: 'srv-2',
          port: 5173,
          wsPath: '/api/server/srv-2/tcp-tunnel',
          expiresAt: Date.now() + 60_000,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const capOpen = vi.fn(async () => ({ tunnelId: 'cap-tun-1', localPort: 51234 }));
    const capClose = vi.fn(async () => {});
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      isPluginAvailable: (name: string) => name === 'LocalTcpTunnel',
      Plugins: {
        LocalTcpTunnel: {
          open: capOpen,
          close: capClose,
        },
      },
    };

    const { configure } = await import('../src/api.js');
    configure('https://app.im.codes');
    const { LocalWebPreviewPanel } = await import('../src/components/LocalWebPreviewPanel.js');
    const { container, unmount } = render(
      h(LocalWebPreviewPanel as never, { serverId: 'srv-2', port: 5173, path: '/' }),
    );

    await waitFor(() => {
      expect(capOpen).toHaveBeenCalledTimes(1);
    });
    const iframe = container.querySelector('iframe') as HTMLIFrameElement;
    expect(iframe.src).toBe('http://127.0.0.1:51234/');

    unmount();
    await waitFor(() => {
      expect(capClose).toHaveBeenCalledWith({ tunnelId: 'cap-tun-1' });
    });
  });
});
