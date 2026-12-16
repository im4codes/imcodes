/**
 * @vitest-environment jsdom
 */
import { act, cleanup, render } from '@testing-library/preact';
import { h } from 'preact';
import { useContext, useEffect } from 'preact/hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MachineListItem } from '../src/api/machines.js';

const { listControllableMachinesMock } = vi.hoisted(() => ({
  listControllableMachinesMock: vi.fn<() => Promise<MachineListItem[]>>(),
}));

vi.mock('../src/api/machines.js', () => ({
  listControllableMachines: listControllableMachinesMock,
}));

import {
  ChatMachinePresenceContext,
  ChatMachinePresenceProvider,
  MACHINE_PRESENCE_POLL_INTERVAL_MS,
} from '../src/chat-machine-presence.js';

function makeMachine(online: boolean, lastSeenMs = 1_000): MachineListItem {
  return {
    nodeId: 'node_1',
    serverId: 'srv_1',
    refName: 'mini',
    displayName: 'Mini',
    online,
    lastSeenMs,
    execEnabled: true,
    accessRole: 'owner',
    capabilities: [],
  };
}

function trackScopedIntervals(targetDelayMs: number) {
  const activeHandles = new Set<unknown>();
  const origSetInterval = window.setInterval.bind(window);
  const origClearInterval = window.clearInterval.bind(window);

  const setSpy = vi.spyOn(window, 'setInterval').mockImplementation(((
    handler: TimerHandler,
    timeout?: number,
    ...args: unknown[]
  ) => {
    const id = origSetInterval(handler, timeout, ...args);
    if (timeout === targetDelayMs) {
      activeHandles.add(id);
    }
    return id;
  }) as typeof window.setInterval);

  const clearSpy = vi.spyOn(window, 'clearInterval').mockImplementation(((id?: number) => {
    if (id !== undefined) {
      activeHandles.delete(id);
    }
    origClearInterval(id);
  }) as typeof window.clearInterval);

  return {
    activeCount: () => activeHandles.size,
    restore: () => {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    },
  };
}

describe('ChatMachinePresenceProvider', () => {
  const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');

  beforeEach(() => {
    vi.useFakeTimers();
    listControllableMachinesMock.mockReset();
  });

  afterEach(() => {
    cleanup();
    if (originalVisibility) {
      Object.defineProperty(document, 'visibilityState', originalVisibility);
    } else {
      delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState;
    }
    vi.useRealTimers();
  });

  it('stays completely idle with zero /api/machines polls and zero active intervals when no consumer subscribes', async () => {
    const tracker = trackScopedIntervals(MACHINE_PRESENCE_POLL_INTERVAL_MS);
    try {
      render(
        <ChatMachinePresenceProvider scope="acct_1" onTerminalClick={vi.fn()} terminalLabel="Terminal">
          <div>idle</div>
        </ChatMachinePresenceProvider>,
      );

      expect(tracker.activeCount()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      await act(async () => {
        vi.advanceTimersByTime(120_000);
      });
      expect(listControllableMachinesMock).not.toHaveBeenCalled();
      expect(tracker.activeCount()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      tracker.restore();
    }
  });

  it('clears and re-arms the actual presence interval across visibility and subscriber lifecycle, and ignores lastSeenMs-only heartbeat updates', async () => {
    let vis: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => vis,
    });

    let onlineState = true;
    let lastSeenMs = 1_000;
    listControllableMachinesMock.mockImplementation(async () => [makeMachine(onlineState, lastSeenMs)]);

    const renderedSnapshots: Array<readonly MachineListItem[]> = [];
    function Consumer() {
      const ctx = useContext(ChatMachinePresenceContext);
      const subscribe = ctx.subscribePresence;
      useEffect(() => subscribe?.(), [subscribe]);
      renderedSnapshots.push(ctx.machines);
      return <span>{ctx.machines[0]?.online ? 'on' : 'off'}</span>;
    }

    const tracker = trackScopedIntervals(MACHINE_PRESENCE_POLL_INTERVAL_MS);
    try {
      const view = render(
        <ChatMachinePresenceProvider scope="acct_1" onTerminalClick={vi.fn()} terminalLabel="Terminal">
          <Consumer />
        </ChatMachinePresenceProvider>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(MACHINE_PRESENCE_POLL_INTERVAL_MS).toBeGreaterThanOrEqual(30_000);
      expect(tracker.activeCount()).toBe(1);
      expect(listControllableMachinesMock).toHaveBeenCalledTimes(1);
      const snapshotCountAfterInitialLoad = renderedSnapshots.length;
      const loadedRef = renderedSnapshots.at(-1);
      expect(loadedRef).toHaveLength(1);

      // Before 30s passes, no additional poll fires
      await act(async () => {
        vi.advanceTimersByTime(29_000);
        await Promise.resolve();
      });
      expect(listControllableMachinesMock).toHaveBeenCalledTimes(1);
      expect(tracker.activeCount()).toBe(1);

      // At 30s, polls once; when only lastSeenMs changes, reference stays identical with 0 consumer re-renders
      lastSeenMs = 31_000;
      await act(async () => {
        vi.advanceTimersByTime(1_000);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(listControllableMachinesMock).toHaveBeenCalledTimes(2);
      expect(renderedSnapshots.length).toBe(snapshotCountAfterInitialLoad);
      expect(renderedSnapshots.at(-1)).toBe(loadedRef);

      // Hide page -> clears actual interval handle immediately (0 active) and triggers 0 polls across 90s
      await act(async () => {
        vis = 'hidden';
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(tracker.activeCount()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);

      await act(async () => {
        vi.advanceTimersByTime(90_000);
        await Promise.resolve();
      });
      expect(listControllableMachinesMock).toHaveBeenCalledTimes(2);
      expect(tracker.activeCount()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);

      // Visible again with changed online status -> re-arms exactly 1 interval, refreshes immediately, updates consumer
      onlineState = false;
      await act(async () => {
        vis = 'visible';
        document.dispatchEvent(new Event('visibilitychange'));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(tracker.activeCount()).toBe(1);
      expect(vi.getTimerCount()).toBe(1);
      expect(listControllableMachinesMock).toHaveBeenCalledTimes(3);
      expect(renderedSnapshots.length).toBeGreaterThan(snapshotCountAfterInitialLoad);
      expect(renderedSnapshots.at(-1)?.[0]?.online).toBe(false);

      // Last subscriber unmounts while Provider remains mounted -> clears actual interval handle (0 active)
      view.rerender(
        <ChatMachinePresenceProvider scope="acct_1" onTerminalClick={vi.fn()} terminalLabel="Terminal">
          <div>no-subscribers</div>
        </ChatMachinePresenceProvider>,
      );
      expect(tracker.activeCount()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);

      await act(async () => {
        vi.advanceTimersByTime(60_000);
        await Promise.resolve();
      });
      expect(listControllableMachinesMock).toHaveBeenCalledTimes(3);
      expect(tracker.activeCount()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      tracker.restore();
    }
  });
});
