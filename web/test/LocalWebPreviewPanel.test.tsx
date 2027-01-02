/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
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

  it('renders synced bookmarks and App-required banner in plain web browser with close button and zero tunnel ticket calls', async () => {
    const fetchMock = vi.fn(async (url: unknown) => {
      if (String(url).includes('/api/local-preview-bookmarks')) {
        return new Response(JSON.stringify({
          ok: true,
          bookmarks: [{
            id: 'bm-web-1',
            title: 'Web Card',
            serverId: 'srv-1',
            serverNameSnapshot: 'Office Mac',
            port: 3000,
            path: '/app',
            pinned: true,
            createdAt: 1,
            updatedAt: 2,
          }],
          revision: 1,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const onClosePanel = vi.fn();

    const { LocalWebPreviewPanel } = await import('../src/components/LocalWebPreviewPanel.js');
    const { container, findByTestId, getByTestId } = render(
      h(LocalWebPreviewPanel as never, { serverId: 'srv-1', port: 3000, path: '/app', isMobile: true, onClosePanel }),
    );

    expect(getByTestId('local-web-preview-app-required')).toBeTruthy();
    expect(container.textContent).toContain('localWebPreview.appRequiredTitle');
    expect(container.textContent).toContain('localWebPreview.downloadApp');
    expect(container.querySelector('iframe')).toBeNull();
    await findByTestId('lpb-card-bm-web-1');
    // Mobile browser state retains close entry.
    fireEvent.click(getByTestId('lpb-close-panel-btn'));
    expect(onClosePanel).toHaveBeenCalledTimes(1);
    // Bookmarks read works, zero TCP tunnel ticket calls.
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/api/local-preview-bookmarks'))).toBe(true);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/tcp-tunnel/ticket'))).toBe(false);
  });

  it('reuses live tunnel on Refresh and same-port launchToken change, passes sequential preferredPorts, recovers after tunnel drop, and switches port cleanly', async () => {
    let ticketSeq = 0;
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      if (String(url).includes('/api/local-preview-bookmarks')) {
        return new Response(JSON.stringify({ ok: true, bookmarks: [], revision: 0 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      ticketSeq += 1;
      const body = init?.body ? JSON.parse(String(init.body)) as { port: number } : { port: 3000 };
      return new Response(
        JSON.stringify({
          ok: true,
          ticket: `t-pc-${ticketSeq}`,
          serverId: 'srv-1',
          port: body.port,
          wsPath: '/api/server/srv-1/tcp-tunnel',
          expiresAt: Date.now() + 60_000,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    let tunnelSeq = 0;
    const closedListeners = new Set<(ev: { tunnelId: string; reason?: string }) => void>();
    const openMock = vi.fn(async () => {
      tunnelSeq += 1;
      return { tunnelId: `tun-${tunnelSeq}`, localPort: 45120 + tunnelSeq };
    });
    const closeMock = vi.fn(async () => true);
    const navigateMock = vi.fn(async () => true);
    (window as unknown as { __IMCODES_PC_APP__: unknown }).__IMCODES_PC_APP__ = {
      isElectron: true,
      localTunnel: {
        open: openMock,
        close: closeMock,
        closeAll: vi.fn(async () => true),
        navigate: navigateMock,
        subscribeClosed: (fn: (ev: { tunnelId: string; reason?: string }) => void) => {
          closedListeners.add(fn);
          return () => closedListeners.delete(fn);
        },
      },
    };

    const { configure } = await import('../src/api.js');
    configure('https://app.im.codes');
    const { LocalWebPreviewPanel } = await import('../src/components/LocalWebPreviewPanel.js');

    const { container, getByText, rerender, unmount } = render(
      h(LocalWebPreviewPanel as never, { serverId: 'srv-1', port: 3000, path: '/app', launchToken: 1 }),
    );

    await waitFor(() => {
      expect(openMock).toHaveBeenCalledTimes(1);
    });
    const firstCall = openMock.mock.calls[0]?.[0] as { wsUrl: string; preferredPorts?: number[] };
    expect(firstCall.wsUrl).toBe('wss://app.im.codes/api/server/srv-1/tcp-tunnel?ticket=t-pc-1');
    expect(firstCall.preferredPorts).toEqual(Array.from({ length: 16 }, (_, i) => 3000 + i));
    expect((container.querySelector('iframe') as HTMLIFrameElement).src).toBe('http://127.0.0.1:45121/app');
    expect(localStorage.getItem('imcodes_local_preview_sticky_ports')).toBeNull();

    // Refresh on a healthy live tunnel reloads iframe in place without closing or reopening
    fireEvent.click(getByText('localWebPreview.refresh'));
    await waitFor(() => {
      expect((container.querySelector('iframe') as HTMLIFrameElement).src).toBe('http://127.0.0.1:45121/app');
    });
    expect(openMock).toHaveBeenCalledTimes(1);
    expect(closeMock).not.toHaveBeenCalled();

    // Clicking another chat link on the same (serverId, port) with a new path reuses the live tunnel
    rerender(h(LocalWebPreviewPanel as never, { serverId: 'srv-1', port: 3000, path: '/cn/', launchToken: 2 }));
    await waitFor(() => {
      expect((container.querySelector('iframe') as HTMLIFrameElement).src).toBe('http://127.0.0.1:45121/cn/');
    });
    expect(openMock).toHaveBeenCalledTimes(1);
    expect(closeMock).not.toHaveBeenCalled();

    // Unsolicited WS tunnel drop clears dead iframe, displays error, and Refresh recovers cleanly
    // while passing the same sequential preferredPorts starting from targetPort (no drifted MRU)
    await act(async () => {
      for (const fn of closedListeners) fn({ tunnelId: 'tun-1', reason: 'tunnel_ws_closed' });
    });
    expect(container.querySelector('iframe:not([data-imcodes-iframe-teardown-sink])')).toBeNull();
    const retiringWsIframe = container.querySelector('iframe[data-imcodes-iframe-teardown-sink]') as HTMLIFrameElement | null;
    if (retiringWsIframe) {
      fireEvent.load(retiringWsIframe);
    }
    await waitFor(() => {
      expect(container.querySelector('iframe')).toBeNull();
    }, { timeout: 2000 });
    expect(container.textContent).toContain('localWebPreview.openFailed');

    fireEvent.click(getByText('localWebPreview.refresh'));
    await waitFor(() => {
      expect(openMock).toHaveBeenCalledTimes(2);
    });
    const secondCall = openMock.mock.calls[1]?.[0] as { wsUrl: string; preferredPorts?: number[] };
    expect(secondCall.preferredPorts).toEqual(Array.from({ length: 16 }, (_, i) => 3000 + i));
    expect((container.querySelector('iframe') as HTMLIFrameElement).src).toBe('http://127.0.0.1:45122/cn/');

    // Committed port prop change closes previous tunnel immediately and opens new port
    rerender(h(LocalWebPreviewPanel as never, { serverId: 'srv-1', port: 8080, path: '/app', launchToken: 3 }));
    await waitFor(() => {
      expect(closeMock).toHaveBeenCalledWith({ tunnelId: 'tun-2' });
      expect(openMock).toHaveBeenCalledTimes(3);
    });
    const ticketCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('/tcp-tunnel/ticket'));
    const lastTicketCall = ticketCalls()[ticketCalls().length - 1]!;
    expect(JSON.parse(String((lastTicketCall[1] as RequestInit).body))).toEqual({ port: 8080 });
    const thirdCall = openMock.mock.calls[2]?.[0] as { wsUrl: string; preferredPorts?: number[] };
    expect(thirdCall.preferredPorts).toEqual(Array.from({ length: 16 }, (_, i) => 8080 + i));
    expect((container.querySelector('iframe') as HTMLIFrameElement).src).toBe('http://127.0.0.1:45123/app');

    // Close button closes tunnel
    fireEvent.click(getByText('localWebPreview.closePreview'));
    await waitFor(() => {
      expect(closeMock).toHaveBeenCalledWith({ tunnelId: 'tun-3' });
    });
    expect(container.querySelector('iframe')).toBeNull();

    // Opening again then unmounting also closes tunnel, and reopening passes sequential preferredPorts
    fireEvent.click(getByText('localWebPreview.open'));
    await waitFor(() => {
      expect(openMock).toHaveBeenCalledTimes(4);
    });
    const fourthCall = openMock.mock.calls[3]?.[0] as { preferredPorts?: number[] };
    expect(fourthCall.preferredPorts).toEqual(Array.from({ length: 16 }, (_, i) => 8080 + i));
    unmount();
    await waitFor(() => {
      expect(closeMock).toHaveBeenCalledWith({ tunnelId: 'tun-4' });
    });

    // Fresh mount after unmount still requests targetPort first sequentially (never drifted old port)
    const remount = render(
      h(LocalWebPreviewPanel as never, { serverId: 'srv-1', port: 8080, path: '/app', launchToken: 4 }),
    );
    await waitFor(() => {
      expect(openMock).toHaveBeenCalledTimes(5);
    });
    const fifthCall = openMock.mock.calls[4]?.[0] as { preferredPorts?: number[] };
    expect(fifthCall.preferredPorts).toEqual(Array.from({ length: 16 }, (_, i) => 8080 + i));
    remount.unmount();
  });

  it('navigates live iframe in place on external controlled path change without reopening tunnel or hijacking onDraftChange typing echoes', async () => {
    let ticketSeq = 0;
    const fetchMock = vi.fn(async (url: unknown) => {
      if (String(url).includes('/api/local-preview-bookmarks')) {
        return new Response(JSON.stringify({ ok: true, bookmarks: [], revision: 0 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      ticketSeq += 1;
      return new Response(
        JSON.stringify({
          ok: true,
          ticket: `t-path-${ticketSeq}`,
          serverId: 'srv-path',
          port: 18101,
          wsPath: '/api/server/srv-path/tcp-tunnel',
          expiresAt: Date.now() + 60_000,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    const ticketCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('/tcp-tunnel/ticket'));
    vi.stubGlobal('fetch', fetchMock);

    const openMock = vi.fn(async () => ({ tunnelId: 'tun-path-1', localPort: 18101 }));
    const closeMock = vi.fn(async () => true);
    (window as unknown as { __IMCODES_PC_APP__: unknown }).__IMCODES_PC_APP__ = {
      isElectron: true,
      localTunnel: {
        open: openMock,
        close: closeMock,
        closeAll: vi.fn(async () => true),
        subscribeClosed: () => () => {},
      },
    };

    const { configure } = await import('../src/api.js');
    configure('https://app.im.codes');
    const { useState } = await import('preact/hooks');
    const { LocalWebPreviewPanel } = await import('../src/components/LocalWebPreviewPanel.js');

    let pushExternalPath!: (next: string) => void;
    function Harness() {
      const [draftPort, setDraftPort] = useState('18101');
      const [draftPath, setDraftPath] = useState('/');
      pushExternalPath = setDraftPath;
      return h(LocalWebPreviewPanel as never, {
        serverId: 'srv-path',
        port: draftPort,
        path: draftPath,
        onDraftChange: ({ port, path }: { port: string; path: string }) => {
          setDraftPort(port);
          setDraftPath(path);
        },
      });
    }

    const { container, unmount } = render(h(Harness, null));
    await waitFor(() => {
      expect(openMock).toHaveBeenCalledTimes(1);
    });
    expect((container.querySelector('iframe') as HTMLIFrameElement).src).toBe('http://127.0.0.1:18101/');
    expect(ticketCalls()).toHaveLength(1);

    // 1. Typing in path input echoes back through onDraftChange -> MUST NOT navigate iframe yet
    const pathInput = container.querySelectorAll('input')[1] as HTMLInputElement;
    fireEvent.input(pathInput, { currentTarget: { value: '/draft-only' }, target: { value: '/draft-only' } });
    await act(async () => {
      await Promise.resolve();
    });
    expect((container.querySelector('iframe') as HTMLIFrameElement).src).toBe('http://127.0.0.1:18101/');
    expect(ticketCalls()).toHaveLength(1);
    expect(openMock).toHaveBeenCalledTimes(1);
    expect(closeMock).not.toHaveBeenCalled();

    // 2. External controlled path change on same port updates iframe in place with zero ticket/tunnel churn
    await act(async () => {
      pushExternalPath('/docs/en/');
    });
    await waitFor(() => {
      expect((container.querySelector('iframe') as HTMLIFrameElement).src).toBe('http://127.0.0.1:18101/docs/en/');
    });
    expect(ticketCalls()).toHaveLength(1);
    expect(openMock).toHaveBeenCalledTimes(1);
    expect(closeMock).not.toHaveBeenCalled();

    unmount();
  });

  it('preserves uncommitted local path draft when port input is edited with a fixed path prop and no onDraftChange', async () => {
    let ticketSeq = 0;
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      if (String(url).includes('/api/local-preview-bookmarks')) {
        return new Response(JSON.stringify({ ok: true, bookmarks: [], revision: 0 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      ticketSeq += 1;
      const body = init?.body ? JSON.parse(String(init.body)) as { port: number } : { port: 3000 };
      return new Response(
        JSON.stringify({
          ok: true,
          ticket: `t-fixed-${ticketSeq}`,
          serverId: 'srv-fixed',
          port: body.port,
          wsPath: '/api/server/srv-fixed/tcp-tunnel',
          expiresAt: Date.now() + 60_000,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    let tunSeq = 0;
    const openMock = vi.fn(async () => {
      tunSeq += 1;
      return { tunnelId: `tun-fixed-${tunSeq}`, localPort: 19000 + tunSeq };
    });
    const closeMock = vi.fn(async () => true);
    (window as unknown as { __IMCODES_PC_APP__: unknown }).__IMCODES_PC_APP__ = {
      isElectron: true,
      localTunnel: {
        open: openMock,
        close: closeMock,
        closeAll: vi.fn(async () => true),
        subscribeClosed: () => () => {},
      },
    };

    const { configure } = await import('../src/api.js');
    configure('https://app.im.codes');
    const { LocalWebPreviewPanel } = await import('../src/components/LocalWebPreviewPanel.js');

    const { container, getByText, unmount } = render(
      h(LocalWebPreviewPanel as never, { serverId: 'srv-fixed', port: 3000, path: '/' }),
    );
    await waitFor(() => {
      expect(openMock).toHaveBeenCalledTimes(1);
    });

    const inputs = container.querySelectorAll('input');
    const portInput = inputs[0] as HTMLInputElement;
    const pathInput = inputs[1] as HTMLInputElement;

    // Edit path first, then edit port (no onDraftChange provided)
    fireEvent.input(pathInput, { currentTarget: { value: '/new-draft' }, target: { value: '/new-draft' } });
    fireEvent.input(portInput, { currentTarget: { value: '4000' }, target: { value: '4000' } });
    await act(async () => {
      await Promise.resolve();
    });
    expect(pathInput.value).toBe('/new-draft');

    // Submitting must open port 4000 using the preserved /new-draft path
    fireEvent.click(getByText('localWebPreview.open'));
    await waitFor(() => {
      expect(openMock).toHaveBeenCalledTimes(2);
    });
    const ticketCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('/tcp-tunnel/ticket'));
    const lastTicketCall = ticketCalls()[ticketCalls().length - 1]!;
    expect(JSON.parse(String((lastTicketCall[1] as RequestInit).body))).toEqual({ port: 4000 });
    expect((container.querySelector('iframe') as HTMLIFrameElement).src).toBe('http://127.0.0.1:19002/new-draft');
    unmount();
  });

  it('supports Capacitor LocalTcpTunnel native mobile plugin contract', async () => {
    const fetchMock = vi.fn(async (url: unknown) => {
      if (String(url).includes('/api/local-preview-bookmarks')) {
        return new Response(JSON.stringify({ ok: true, bookmarks: [], revision: 0 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          ok: true,
          ticket: 't-cap-1',
          serverId: 'srv-2',
          port: 5173,
          wsPath: '/api/server/srv-2/tcp-tunnel',
          expiresAt: Date.now() + 60_000,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const capOpen = vi.fn(async () => ({ tunnelId: 'cap-tun-1', localPort: 51234 }));
    const capClose = vi.fn(async () => {});
    const removeListenerMock = vi.fn(async () => {});
    const tunnelClosedListeners = new Set<(ev: { tunnelId: string; reason?: string }) => void>();
    const addListenerMock = vi.fn(async (eventName: string, fn: (ev: { tunnelId: string; reason?: string }) => void) => {
      if (eventName === 'tunnelClosed') tunnelClosedListeners.add(fn);
      return {
        remove: async () => {
          tunnelClosedListeners.delete(fn);
          await removeListenerMock();
        },
      };
    });
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      isPluginAvailable: (name: string) => name === 'LocalTcpTunnel',
      Plugins: {
        LocalTcpTunnel: {
          open: capOpen,
          close: capClose,
          addListener: addListenerMock,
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
      expect(addListenerMock).toHaveBeenCalledWith('tunnelClosed', expect.any(Function));
    });
    const iframe = container.querySelector('iframe') as HTMLIFrameElement;
    expect(iframe.src).toBe('http://127.0.0.1:51234/');

    // Native plugin tunnelClosed event clears iframe and shows error state
    await act(async () => {
      for (const fn of tunnelClosedListeners) fn({ tunnelId: 'cap-tun-1', reason: 'tunnel_ws_closed' });
    });
    expect(container.querySelector('iframe:not([data-imcodes-iframe-teardown-sink])')).toBeNull();
    const retiringCapIframe = container.querySelector('iframe[data-imcodes-iframe-teardown-sink]') as HTMLIFrameElement | null;
    if (retiringCapIframe) {
      fireEvent.load(retiringCapIframe);
    }
    await waitFor(() => {
      expect(container.querySelector('iframe')).toBeNull();
    }, { timeout: 2000 });
    expect(container.textContent).toContain('localWebPreview.openFailed');

    unmount();
    await waitFor(() => {
      expect(removeListenerMock).toHaveBeenCalledTimes(1);
    });
  });

  it('supports Capacitor registerPlugin resolution when Plugins.LocalTcpTunnel is not pre-populated (Android/iOS native bridge)', async () => {
    const fetchMock = vi.fn(async (url: unknown) => {
      if (String(url).includes('/api/local-preview-bookmarks')) {
        return new Response(JSON.stringify({ ok: true, bookmarks: [], revision: 0 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          ok: true,
          ticket: 't-cap-2',
          serverId: 'srv-3',
          port: 4000,
          wsPath: '/api/server/srv-3/tcp-tunnel',
          expiresAt: Date.now() + 60_000,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const capOpen = vi.fn(async () => ({ tunnelId: 'cap-tun-android', localPort: 52345 }));
    const capClose = vi.fn(async () => {});
    const removeListenerMock = vi.fn(async () => {});
    const addListenerMock = vi.fn(async () => ({ remove: removeListenerMock }));
    const forbiddenProxyTraps: string[] = [];

    // Emulate Capacitor 8's Proxy returned by registerPlugin() where any arbitrary property access
    // (including `.then` or `.subscribeClosed`) synthesizes a native method wrapper function.
    const capProxy = new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'open') return capOpen;
          if (prop === 'close') return capClose;
          if (prop === 'closeAll') return vi.fn(async () => ({ closed: true }));
          if (prop === 'addListener') return addListenerMock;
          return (..._args: unknown[]) => {
            forbiddenProxyTraps.push(String(prop));
            return Promise.reject(new Error(`Unexpected native method call: ${String(prop)}`));
          };
        },
      },
    );

    vi.doMock('@capacitor/core', () => ({
      registerPlugin: vi.fn(() => capProxy),
    }));

    (globalThis as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      isPluginAvailable: (name: string) => name === 'LocalTcpTunnel',
      Plugins: {},
    };

    const { configure } = await import('../src/api.js');
    configure('https://app.im.codes');
    const { LocalWebPreviewPanel } = await import('../src/components/LocalWebPreviewPanel.js');
    const { container, unmount } = render(
      h(LocalWebPreviewPanel as never, { serverId: 'srv-3', port: 4000, path: '/dash' }),
    );

    await waitFor(() => {
      expect(capOpen).toHaveBeenCalledTimes(1);
      expect(addListenerMock).toHaveBeenCalledWith('tunnelClosed', expect.any(Function));
    });
    expect(forbiddenProxyTraps).toEqual([]);
    const iframe = container.querySelector('iframe') as HTMLIFrameElement;
    expect(iframe.src).toBe('http://127.0.0.1:52345/dash');

    unmount();
    await waitFor(() => {
      expect(capClose).toHaveBeenCalledWith({ tunnelId: 'cap-tun-android' });
      expect(removeListenerMock).toHaveBeenCalledTimes(1);
    });
    vi.doUnmock('@capacitor/core');
  });

  it('rejects mounting a stale preview when tunnelClosed arrives before open() resolves', async () => {
    let ticketSeq = 0;
    const fetchMock = vi.fn(async (url: unknown) => {
      if (String(url).includes('/api/local-preview-bookmarks')) {
        return new Response(JSON.stringify({ ok: true, bookmarks: [], revision: 0 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      ticketSeq += 1;
      return new Response(
        JSON.stringify({
          ok: true,
          ticket: `t-race-${ticketSeq}`,
          serverId: 'srv-race',
          port: 3000,
          wsPath: '/api/server/srv-race/tcp-tunnel',
          expiresAt: Date.now() + 60_000,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    let resolveFirstOpen!: (val: { tunnelId: string; localPort: number }) => void;
    let openCount = 0;
    const capOpen = vi.fn(
      () =>
        new Promise<{ tunnelId: string; localPort: number }>((resolve) => {
          openCount += 1;
          if (openCount === 1) {
            resolveFirstOpen = resolve;
          } else {
            resolve({ tunnelId: 'cap-race-2', localPort: 54321 });
          }
        }),
    );
    const capClose = vi.fn(async () => {});
    const closedListeners = new Set<(ev: { tunnelId: string; reason?: string }) => void>();
    const addListenerMock = vi.fn(async (eventName: string, fn: (ev: { tunnelId: string; reason?: string }) => void) => {
      if (eventName === 'tunnelClosed') closedListeners.add(fn);
      return {
        remove: async () => {
          closedListeners.delete(fn);
        },
      };
    });

    (globalThis as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      isPluginAvailable: (name: string) => name === 'LocalTcpTunnel',
      Plugins: {
        LocalTcpTunnel: {
          open: capOpen,
          close: capClose,
          addListener: addListenerMock,
        },
      },
    };

    const { configure } = await import('../src/api.js');
    configure('https://app.im.codes');
    const { LocalWebPreviewPanel } = await import('../src/components/LocalWebPreviewPanel.js');
    const { container, getByText, unmount } = render(
      h(LocalWebPreviewPanel as never, { serverId: 'srv-race', port: 3000, path: '/' }),
    );

    await waitFor(() => {
      expect(capOpen).toHaveBeenCalledTimes(1);
      expect(addListenerMock).toHaveBeenCalledWith('tunnelClosed', expect.any(Function));
    });

    // Bridge delivers tunnelClosed BEFORE the in-flight open() Promise resolves
    await act(async () => {
      for (const fn of closedListeners) fn({ tunnelId: 'cap-race-1', reason: 'tunnel_ws_error' });
    });

    // Now the in-flight open() Promise resolves with that already-closed tunnelId
    await act(async () => {
      resolveFirstOpen({ tunnelId: 'cap-race-1', localPort: 53456 });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(container.textContent).toContain('localWebPreview.openFailed');
    });
    expect(container.querySelector('iframe')).toBeNull();
    expect(capClose).toHaveBeenCalledWith({ tunnelId: 'cap-race-1' });

    // Refresh subsequently opens a clean healthy tunnel
    fireEvent.click(getByText('localWebPreview.refresh'));
    await waitFor(() => {
      expect(capOpen).toHaveBeenCalledTimes(2);
      expect((container.querySelector('iframe') as HTMLIFrameElement | null)?.src).toBe('http://127.0.0.1:54321/');
    });

    unmount();
    await waitFor(() => {
      expect(capClose).toHaveBeenCalledWith({ tunnelId: 'cap-race-2' });
    });
  });

  it('shows error on native app_backgrounded rejection and recovers when reopened in foreground', async () => {
    const fetchMock = vi.fn(async (url: unknown) => {
      if (String(url).includes('/api/local-preview-bookmarks')) {
        return new Response(JSON.stringify({ ok: true, bookmarks: [], revision: 0 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          ok: true,
          ticket: 't-bg-1',
          serverId: 'srv-bg',
          port: 3000,
          wsPath: '/api/server/srv-bg/tcp-tunnel',
          expiresAt: Date.now() + 60_000,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    let callSeq = 0;
    const capOpen = vi.fn(async () => {
      callSeq += 1;
      if (callSeq === 1) {
        throw new Error('App is in background');
      }
      return { tunnelId: 'cap-fg-1', localPort: 54567 };
    });
    const capClose = vi.fn(async () => {});
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      isPluginAvailable: (name: string) => name === 'LocalTcpTunnel',
      Plugins: {
        LocalTcpTunnel: {
          open: capOpen,
          close: capClose,
          addListener: vi.fn(async () => ({ remove: async () => {} })),
        },
      },
    };

    const { configure } = await import('../src/api.js');
    configure('https://app.im.codes');
    const { LocalWebPreviewPanel } = await import('../src/components/LocalWebPreviewPanel.js');
    const { container, getByText, unmount } = render(
      h(LocalWebPreviewPanel as never, { serverId: 'srv-bg', port: 3000, path: '/' }),
    );

    await waitFor(() => {
      expect(capOpen).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain('App is in background');
    });
    expect(container.querySelector('iframe')).toBeNull();

    // Returning to foreground and refreshing opens a fresh tunnel
    fireEvent.click(getByText('localWebPreview.refresh'));
    await waitFor(() => {
      expect(capOpen).toHaveBeenCalledTimes(2);
      expect((container.querySelector('iframe') as HTMLIFrameElement | null)?.src).toBe('http://127.0.0.1:54567/');
    });

    unmount();
    await waitFor(() => {
      expect(capClose).toHaveBeenCalledWith({ tunnelId: 'cap-fg-1' });
    });
  });

  it('pauses hidden mini-app bookmark polling and aborts in-flight requests while tunnel is connecting, failed, or closed unexpectedly', async () => {
    vi.useFakeTimers();
    try {
      const miniAppSignals: Array<AbortSignal | null | undefined> = [];
      let rejectTicket!: (err: Error) => void;
      const closedListeners = new Set<(ev: { tunnelId: string; reason?: string }) => void>();
      let ticketCount = 0;

      const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
        const s = String(url);
        if (s.includes('/api/local-preview-bookmarks')) {
          return new Response(JSON.stringify({
            ok: true,
            bookmarks: [{
              id: 'bm-ma-1',
              title: 'Notes',
              serverId: 'srv-1',
              serverNameSnapshot: 'Host 1',
              port: 18401,
              path: '/',
              pinned: false,
              managedAppId: 'notes',
              createdAt: 1,
              updatedAt: 1,
            }],
            revision: 1,
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (s.includes('/api/mini-apps')) {
          miniAppSignals.push(init?.signal ?? null);
          return new Promise<Response>(() => {});
        }
        if (s.includes('/tcp-tunnel/ticket')) {
          ticketCount += 1;
          if (ticketCount === 1) {
            return new Promise<Response>((_res, rej) => { rejectTicket = rej; });
          }
          return new Response(JSON.stringify({
            ok: true,
            ticket: 't-ma-2',
            serverId: 'srv-1',
            port: 18401,
            wsPath: '/api/server/srv-1/tcp-tunnel',
            expiresAt: Date.now() + 60_000,
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });
      vi.stubGlobal('fetch', fetchMock);

      const openMock = vi.fn(async () => ({ tunnelId: 'tun-ma-2', localPort: 45201 }));
      const closeMock = vi.fn(async () => true);
      (window as unknown as { __IMCODES_PC_APP__: unknown }).__IMCODES_PC_APP__ = {
        isElectron: true,
        localTunnel: {
          open: openMock,
          close: closeMock,
          closeAll: vi.fn(async () => true),
          subscribeClosed: (fn: (ev: { tunnelId: string; reason?: string }) => void) => {
            closedListeners.add(fn);
            return () => closedListeners.delete(fn);
          },
        },
      };

      const { configure } = await import('../src/api.js');
      configure('https://app.im.codes');
      const { LocalWebPreviewPanel } = await import('../src/components/LocalWebPreviewPanel.js');
      const { getByTestId, unmount } = render(
        h(LocalWebPreviewPanel as never, {
          serverId: 'srv-1',
          servers: [{ id: 'srv-1', name: 'Host 1', online: true }],
        }),
      );

      // Flush initial bookmarks + mini-apps poll.
      for (let i = 0; i < 6; i += 1) {
        await act(async () => { await Promise.resolve(); });
      }
      expect(miniAppSignals.length).toBe(1);
      expect(miniAppSignals[0]?.aborted).toBe(false);

      // 1. Launch managed bookmark -> tunnel connecting (inPreviewMode=true, preview=null).
      fireEvent.click(getByTestId('lpb-launch-bm-ma-1'));
      await act(async () => { await Promise.resolve(); });
      expect(miniAppSignals[0]?.aborted).toBe(true);

      // Advancing timers while connecting sends ZERO new /api/mini-apps requests.
      await act(async () => { vi.advanceTimersByTime(15_000); });
      expect(miniAppSignals.length).toBe(1);

      // 2. Tunnel open fails (stays inPreviewMode=true, preview=null, error shown).
      await act(async () => { rejectTicket(new Error('tunnel refused')); await Promise.resolve(); });
      await act(async () => { vi.advanceTimersByTime(15_000); });
      expect(miniAppSignals.length).toBe(1);

      // 3. Return to bookmarks -> polling resumes immediately.
      fireEvent.click(getByTestId('lpb-back-to-bookmarks-btn'));
      for (let i = 0; i < 4; i += 1) {
        await act(async () => { await Promise.resolve(); });
      }
      expect(miniAppSignals.length).toBe(2);

      // 4. Open succeeds then tunnel drops unexpectedly (inPreviewMode=true, preview=null).
      fireEvent.click(getByTestId('lpb-launch-bm-ma-1'));
      for (let i = 0; i < 6; i += 1) {
        await act(async () => { await Promise.resolve(); });
      }
      await act(async () => {
        for (const fn of closedListeners) fn({ tunnelId: 'tun-ma-2', reason: 'ws_drop' });
      });
      const countAtDrop = miniAppSignals.length;
      await act(async () => { vi.advanceTimersByTime(15_000); });
      expect(miniAppSignals.length).toBe(countAtDrop);

      unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});
