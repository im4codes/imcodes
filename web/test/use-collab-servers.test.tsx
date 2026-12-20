/**
 * @vitest-environment jsdom
 *
 * Tests the REAL `useCollabServers` hook + shared resource behavior:
 * - Initial fetch populates servers and computes online state.
 * - Reopening / calling refetch refreshes newly added servers and status changes.
 * - First fetch failure surfaces error and subsequent reload recovers cleanly.
 * - Concurrent reloads coalesce into a single `/api/server` request.
 */
import { act, cleanup, render, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';

const apiFetchMock = vi.fn();

vi.mock('../src/api.js', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));

import {
  __resetCollabServersForTests,
  reloadCollabServers,
  useCollabServers,
} from '../src/hooks/useCollabServers.js';
import { buildServerSendExtra } from '../src/util/server-send.js';
import { SERVER_SEND_FIELD } from '@shared/server-reference.js';

function Harness() {
  const { servers, loaded, error } = useCollabServers();
  return (
    <div data-loaded={String(loaded)} data-error={error ? 'true' : 'false'}>
      {servers.map((s) => `${s.serverId}:${s.online ? 'on' : 'off'}:${s.name}`).join(',')}
    </div>
  );
}

afterEach(() => {
  cleanup();
  __resetCollabServersForTests();
  vi.clearAllMocks();
});

describe('useCollabServers (real hook)', () => {
  it('refreshes list and online state on reload and propagates updated metadata to send helper', async () => {
    const now = Date.now();
    apiFetchMock
      .mockResolvedValueOnce({
        servers: [{ id: 'srv_mini', name: 'Mini', status: 'online', lastHeartbeatAt: now, remark: 'v1' }],
      })
      .mockResolvedValueOnce({
        servers: [
          { id: 'srv_mini', name: 'Mini', status: 'offline', lastHeartbeatAt: null, remark: 'v2' },
          { id: 'srv_new', name: 'New Box', status: 'online', lastHeartbeatAt: now, remark: 'added' },
        ],
      });

    let latestServers: ReturnType<typeof useCollabServers>['servers'] = [];
    function Capture() {
      const res = useCollabServers();
      latestServers = res.servers;
      return <div data-testid="list">{res.servers.map((s) => s.serverId).join(',')}</div>;
    }

    const { container } = render(<Capture />);
    await waitFor(() => expect(container.textContent).toBe('srv_mini'));
    expect(apiFetchMock).toHaveBeenCalledTimes(1);
    expect(buildServerSendExtra('ping ::(srv_mini)', latestServers)).toEqual({
      [SERVER_SEND_FIELD]: { srv_mini: { name: 'Mini', online: true, remark: 'v1' } },
    });

    await act(async () => {
      await reloadCollabServers();
    });
    await waitFor(() => expect(container.textContent).toBe('srv_new,srv_mini'));
    expect(apiFetchMock).toHaveBeenCalledTimes(2);
    expect(buildServerSendExtra('ping ::(srv_mini) ::(srv_new)', latestServers)).toEqual({
      [SERVER_SEND_FIELD]: {
        srv_mini: { name: 'Mini', online: false, remark: 'v2' },
        srv_new: { name: 'New Box', online: true, remark: 'added' },
      },
    });
  });

  it('recovers after an initial fetch failure and coalesces concurrent reloads', async () => {
    const now = Date.now();
    let resolveSecond!: (value: unknown) => void;
    apiFetchMock
      .mockRejectedValueOnce(new Error('network down'))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve; }));

    const { container } = render(<Harness />);
    await waitFor(() => expect(container.firstElementChild?.getAttribute('data-error')).toBe('true'));
    expect(apiFetchMock).toHaveBeenCalledTimes(1);

    // Two concurrent reloads coalesce into a single request.
    let p1!: Promise<unknown>;
    let p2!: Promise<unknown>;
    await act(async () => {
      p1 = reloadCollabServers();
      p2 = reloadCollabServers();
      expect(apiFetchMock).toHaveBeenCalledTimes(2);
      resolveSecond({
        servers: [{ id: 'srv_ok', name: 'Recovered', status: 'online', lastHeartbeatAt: now }],
      });
      await Promise.all([p1, p2]);
    });

    await waitFor(() => {
      expect(container.firstElementChild?.getAttribute('data-error')).toBe('false');
      expect(container.firstElementChild?.getAttribute('data-loaded')).toBe('true');
      expect(container.textContent).toContain('srv_ok:on:Recovered');
    });
  });
});
