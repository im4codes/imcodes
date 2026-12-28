// @vitest-environment jsdom
import { renderHook, act } from '@testing-library/preact';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { useUnreadCounts } from '../../src/hooks/useUnreadCounts.js';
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
    } as unknown as WsClient,
    emit(msg: ServerMessage) {
      for (const fn of [...listeners]) fn(msg);
    },
  };
}

function makeVisibleEvent(sessionId: string, ts: number): ServerMessage {
  return {
    type: 'timeline.event',
    event: {
      eventId: `ev-${sessionId}-${ts}`,
      sessionId,
      ts,
      seq: ts,
      epoch: 1,
      type: 'assistant.text',
      payload: { text: `msg ${ts}`, streaming: false },
    },
  } as unknown as ServerMessage;
}

describe('useUnreadCounts cross-server / cross-relay / cross-account isolation (P1-03)', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('resets unread counts and lastSeenTs watermark on server, relay, and account switch so same-named sessions never suppress or bleed badges', () => {
    const wsA = createMockWs();
    const wsB = createMockWs();
    const sessions = ['deck_cd_brain', 'deck_other_brain'];

    const { result, rerender } = renderHook(
      (props: { ws: WsClient | null; serverId: string; relay: string | null; userId: string | null }) =>
        useUnreadCounts(sessions, 'deck_other_brain', props.ws, props.serverId, {
          externalRelayOrigin: props.relay,
          accountUserId: props.userId,
        }),
      {
        initialProps: {
          ws: wsA.ws,
          serverId: 'srv-same',
          relay: null as string | null,
          userId: 'user-a' as string | null,
        },
      },
    );

    // Server A / user-a accumulates unread with high ts=5000
    act(() => {
      wsA.emit(makeVisibleEvent('deck_cd_brain', 5000));
    });
    expect(result.current.get('deck_cd_brain')).toBe(1);

    // Switch to external relay with COLLIDING serverId='srv-same'
    rerender({
      ws: wsB.ws,
      serverId: 'srv-same',
      relay: 'https://relay-b.example',
      userId: 'user-a',
    });
    expect(result.current.get('deck_cd_brain') ?? 0).toBe(0);

    // Lower timestamp (ts=100) on relay B must NOT be dropped by relay A's watermark (5000)
    act(() => {
      wsB.emit(makeVisibleEvent('deck_cd_brain', 100));
    });
    expect(result.current.get('deck_cd_brain')).toBe(1);

    // Switch account on same ws/serverId -> clears count and watermark again
    rerender({
      ws: wsB.ws,
      serverId: 'srv-same',
      relay: 'https://relay-b.example',
      userId: 'user-b',
    });
    expect(result.current.get('deck_cd_brain') ?? 0).toBe(0);

    // Verify lastReadTs localStorage keys are strictly namespaced per scope (never bare serverId)
    const keys = Object.keys(localStorage).filter((k) => k.endsWith(':deck_other_brain:lastReadTs'));
    expect(keys.length).toBeGreaterThanOrEqual(2);
    expect(keys).not.toContain('srv-same:deck_other_brain:lastReadTs');
    expect(keys.some((k) => decodeURIComponent(k).includes(encodeURIComponent('https://relay-b.example')))).toBe(true);
  });
});
