// @vitest-environment jsdom
import { renderHook, waitFor } from '@testing-library/preact';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const apiFetchMock = vi.fn();
const relayApiFetchMock = vi.fn();

vi.mock('../../src/api.js', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));
vi.mock('../../src/multi-relay.js', () => ({
  normalizeRelayOrigin: (origin: string) => origin.replace(/\/+$/, '').toLowerCase(),
  relayApiFetch: (...args: unknown[]) => relayApiFetchMock(...args),
}));

import { useCronJobCount } from '../../src/hooks/useCronJobCount.js';

describe('useCronJobCount external-relay & account isolation (P1-08)', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
    relayApiFetchMock.mockReset();
    localStorage.clear();
  });

  it('routes external relay requests through relayApiFetch and resets count on relay/account scope change', async () => {
    apiFetchMock.mockResolvedValue({ jobs: [{ id: 'p1' }, { id: 'p2' }] });
    relayApiFetchMock.mockImplementation(async (origin: string) => {
      if (origin === 'https://relay-a.example') return { jobs: [{ id: 'r1' }, { id: 'r2' }, { id: 'r3' }] };
      return new Promise(() => undefined); // relay-b hangs to confirm immediate reset to 0
    });

    const { result, rerender } = renderHook(
      (props: { relay: string | null; userId: string | null }) =>
        useCronJobCount({
          enabled: true,
          serverId: 'srv-1',
          projectName: 'imcodes',
          ws: null,
          connected: false,
          externalRelayOrigin: props.relay,
          accountUserId: props.userId,
        }),
      {
        initialProps: { relay: null as string | null, userId: 'user-a' as string | null },
      },
    );

    await waitFor(() => expect(result.current).toBe(2));
    expect(apiFetchMock).toHaveBeenCalledWith(
      '/api/cron?serverId=srv-1&projectName=imcodes',
      { accountUserId: 'user-a' },
    );
    expect(relayApiFetchMock).not.toHaveBeenCalled();

    // Switch to external relay A -> must call relayApiFetch (not primary apiFetch)
    rerender({ relay: 'https://relay-a.example/', userId: 'user-a' });
    await waitFor(() => expect(result.current).toBe(3));
    expect(relayApiFetchMock).toHaveBeenCalledWith(
      'https://relay-a.example',
      '/api/cron?serverId=srv-1&projectName=imcodes',
    );
    expect(apiFetchMock).toHaveBeenCalledTimes(1);

    // Switch to external relay B (pending) -> count immediately resets to 0 without showing relay A's stale count
    rerender({ relay: 'https://relay-b.example', userId: 'user-a' });
    await waitFor(() => expect(result.current).toBe(0));
    expect(relayApiFetchMock).toHaveBeenCalledWith(
      'https://relay-b.example',
      '/api/cron?serverId=srv-1&projectName=imcodes',
    );
  });
});
