// @vitest-environment jsdom
import { renderHook, act } from '@testing-library/preact';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { useProviderStatus } from '../../src/hooks/useProviderStatus.js';
import type { WsClient } from '../../src/ws-client.js';
import type { ServerMessage } from '../../src/types.js';

function createMockWs() {
  const listeners = new Set<(msg: ServerMessage) => void>();
  return {
    ws: {
      onMessage(fn: (msg: ServerMessage) => void) {
        listeners.add(fn);
        return () => { listeners.delete(fn); };
      },
      send: vi.fn(),
    } as unknown as WsClient,
    emit(msg: ServerMessage) {
      for (const fn of [...listeners]) fn(msg);
    },
  };
}

describe('useProviderStatus socket-switch isolation (P1-07)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('clears providers, remoteSessions, and pending disconnect grace timers when switching ws or detaching', () => {
    vi.useFakeTimers();
    const wsA = createMockWs();
    const wsB = createMockWs();

    const { result, rerender } = renderHook(
      (props: { ws: WsClient | null }) => useProviderStatus(props.ws),
      { initialProps: { ws: wsA.ws } },
    );

    act(() => {
      wsA.emit({ type: 'provider.status', providerId: 'openclaw', connected: true } as unknown as ServerMessage);
      wsA.emit({
        type: 'provider.sessions_response',
        providerId: 'openclaw',
        sessions: [{ key: 'srv-a-session', displayName: 'Server A OC' }],
      } as unknown as ServerMessage);
      // Trigger a disconnect grace timer on wsA that must not leak onto wsB
      wsA.emit({ type: 'provider.status', providerId: 'openclaw', connected: false } as unknown as ServerMessage);
    });

    expect(result.current.isProviderConnected('openclaw')).toBe(true);
    expect(result.current.getRemoteSessions('openclaw')).toEqual([{ key: 'srv-a-session', displayName: 'Server A OC' }]);

    // Switch to Server B socket
    rerender({ ws: wsB.ws });
    expect(result.current.isProviderConnected('openclaw')).toBe(false);
    expect(result.current.getRemoteSessions('openclaw')).toEqual([]);

    // Server B connects; Server A's stale grace timer must NOT flip it back to false
    act(() => {
      wsB.emit({ type: 'provider.status', providerId: 'openclaw', connected: true } as unknown as ServerMessage);
      vi.advanceTimersByTime(6_000);
    });
    expect(result.current.isProviderConnected('openclaw')).toBe(true);
    expect(result.current.getRemoteSessions('openclaw')).toEqual([]);

    // Detach socket clears state again
    rerender({ ws: null });
    expect(result.current.isProviderConnected('openclaw')).toBe(false);
  });
});
