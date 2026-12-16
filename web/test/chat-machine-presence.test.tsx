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

function makeMachine(online: boolean): MachineListItem {
  return {
    nodeId: 'node_1',
    serverId: 'srv_1',
    refName: 'mini',
    displayName: 'Mini',
    online,
    execEnabled: true,
    accessRole: 'owner',
    capabilities: [],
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

  it('stays completely idle with zero /api/machines polls when no consumer subscribes', async () => {
    render(
      <ChatMachinePresenceProvider scope="acct_1" onTerminalClick={vi.fn()} terminalLabel="Terminal">
        <div>idle</div>
      </ChatMachinePresenceProvider>,
    );

    await act(async () => {
      vi.advanceTimersByTime(120_000);
    });
    expect(listControllableMachinesMock).not.toHaveBeenCalled();
  });

  it('polls at >=30s, pauses completely while hidden, and keeps machine list reference stable on equal payloads', async () => {
    let vis: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => vis,
    });

    let onlineState = true;
    listControllableMachinesMock.mockImplementation(async () => [makeMachine(onlineState)]);

    const renderedSnapshots: Array<readonly MachineListItem[]> = [];
    function Consumer() {
      const ctx = useContext(ChatMachinePresenceContext);
      const subscribe = ctx.subscribePresence;
      useEffect(() => subscribe?.(), [subscribe]);
      renderedSnapshots.push(ctx.machines);
      return <span>{ctx.machines[0]?.online ? 'on' : 'off'}</span>;
    }

    render(
      <ChatMachinePresenceProvider scope="acct_1" onTerminalClick={vi.fn()} terminalLabel="Terminal">
        <Consumer />
      </ChatMachinePresenceProvider>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(MACHINE_PRESENCE_POLL_INTERVAL_MS).toBeGreaterThanOrEqual(30_000);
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

    // At 30s, polls once; equal payload must NOT produce a new consumer render
    await act(async () => {
      vi.advanceTimersByTime(1_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listControllableMachinesMock).toHaveBeenCalledTimes(2);
    expect(renderedSnapshots.length).toBe(snapshotCountAfterInitialLoad);
    expect(renderedSnapshots.at(-1)).toBe(loadedRef);

    // Hide page -> zero polls even after 90s
    await act(async () => {
      vis = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
      vi.advanceTimersByTime(90_000);
      await Promise.resolve();
    });
    expect(listControllableMachinesMock).toHaveBeenCalledTimes(2);

    // Visible again with changed status -> refreshes immediately and notifies consumer
    onlineState = false;
    await act(async () => {
      vis = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(listControllableMachinesMock).toHaveBeenCalledTimes(3);
    expect(renderedSnapshots.length).toBeGreaterThan(snapshotCountAfterInitialLoad);
    expect(renderedSnapshots.at(-1)?.[0]?.online).toBe(false);
  });
});
