/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, cleanup } from '@testing-library/preact';

const requestLocalTcpTunnelTicket = vi.fn();
const openLocalTcpTunnel = vi.fn();
const closeLocalTcpTunnel = vi.fn();
const buildLocalTcpTunnelWsUrl = vi.fn((wsPath: string, ticket: string) => `wss://app.im.codes${wsPath}?ticket=${ticket}`);
const normalizeLocalWebPreviewPath = vi.fn((path: string) => (path.startsWith('/') ? path : `/${path}`));

vi.mock('../../src/local-tcp-tunnel.js', () => ({
  isLocalTcpTunnelSupported: () => true,
  openLocalTcpTunnel: (...args: unknown[]) => openLocalTcpTunnel(...args),
  closeLocalTcpTunnel: (...args: unknown[]) => closeLocalTcpTunnel(...args),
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
  apiFetch: vi.fn(async () => ({ ok: true, bookmarks: [], revision: 0 })),
  getExpectedUserId: () => 'test-user',
  subscribeAuthIdentityChange: () => () => {},
  onUserPrefChanged: () => () => {},
  requestLocalTcpTunnelTicket: (...args: unknown[]) => requestLocalTcpTunnelTicket(...args),
  buildLocalTcpTunnelWsUrl: (...args: unknown[]) => buildLocalTcpTunnelWsUrl(...args),
  normalizeLocalWebPreviewPath: (...args: unknown[]) => normalizeLocalWebPreviewPath(...args),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => ({
      'localWebPreview.title': 'Local Web Preview',
      'localWebPreview.port': 'Port',
      'localWebPreview.path': 'Path',
      'localWebPreview.open': 'Open',
      'localWebPreview.refresh': 'Refresh',
      'localWebPreview.openInNewTab': 'Open in new tab',
      'localWebPreview.closePreview': 'Close preview',
      'localWebPreview.sandboxNote': 'Sandbox note',
      'localWebPreview.initialPathNote': 'Path note',
      'localWebPreview.opening': 'Opening preview…',
      'localWebPreview.empty': 'Empty',
      'localWebPreview.previewing': 'Previewing:',
      'localWebPreview.noServer': 'No server',
      'localWebPreview.invalidPort': 'Invalid port',
      'localWebPreview.openFailed': 'Open failed',
      'common.loading': 'Loading',
    }[key] ?? key),
  }),
}));

import { LocalWebPreviewPanel } from '../../src/components/LocalWebPreviewPanel.js';

afterEach(async () => {
  cleanup();
  // Preact schedules passive hook cleanup through a requestAnimationFrame +
  // timeout pair.  If the jsdom environment tears down before that scheduler
  // drains, the timer can fire after globals such as cancelAnimationFrame have
  // been removed and Vitest reports an unhandled error even though assertions
  // passed.  Drain the pending scheduler while the environment is still alive.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
  });
  vi.clearAllMocks();
});

describe('LocalWebPreviewPanel', () => {
  beforeEach(() => {
    requestLocalTcpTunnelTicket.mockResolvedValue({
      ok: true,
      ticket: 'tok-1',
      serverId: 'server1',
      port: 3000,
      wsPath: '/api/server/server1/tcp-tunnel',
      expiresAt: 1_900_000_000_000,
    });
    openLocalTcpTunnel.mockResolvedValue({
      tunnelId: 'tun-1',
      localPort: 45678,
      transport: 'pc-app',
    });
    closeLocalTcpTunnel.mockResolvedValue(undefined);
  });

  it('renders loopback 127.0.0.1 iframe without restrictive sandbox after open', async () => {
    render(<LocalWebPreviewPanel serverId="server1" port="3000" path="/" />);

    await act(async () => {
      await Promise.resolve();
    });

    const iframe = (await screen.findByTitle('Local Web Preview')) as HTMLIFrameElement;
    expect(iframe.src).toBe('http://127.0.0.1:45678/');
    expect(iframe.getAttribute('sandbox')).toBeNull();
  });

  it('opens the active loopback url in a new tab', async () => {
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
    render(<LocalWebPreviewPanel serverId="server1" port="3000" path="/docs" />);

    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.click(screen.getByText('Open in new tab'));
    expect(openSpy).toHaveBeenCalledWith('http://127.0.0.1:45678/docs', '_blank', 'noopener,noreferrer');
  });

  it('reuses the active tunnel and updates loopback iframe path when refresh is clicked after path edit', async () => {
    render(<LocalWebPreviewPanel serverId="server1" port="3000" path="/" />);

    await act(async () => {
      await Promise.resolve();
    });

    const inputs = document.querySelectorAll('input');
    fireEvent.input(inputs[1] as HTMLInputElement, { currentTarget: { value: '/storybook' }, target: { value: '/storybook' } });
    fireEvent.click(screen.getByText('Refresh'));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const iframe = (await screen.findByTitle('Local Web Preview')) as HTMLIFrameElement;
    expect(iframe.src).toBe('http://127.0.0.1:45678/storybook');
    expect(openLocalTcpTunnel).toHaveBeenCalledTimes(1);
    expect(closeLocalTcpTunnel).toHaveBeenCalledTimes(0);
    expect(openLocalTcpTunnel).toHaveBeenCalledWith(expect.objectContaining({
      wsUrl: 'wss://app.im.codes/api/server/server1/tcp-tunnel?ticket=tok-1',
      preferredPorts: expect.arrayContaining([3000]),
    }));
  });
});
