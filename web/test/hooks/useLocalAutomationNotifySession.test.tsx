import { describe, it, expect, vi, afterEach } from 'vitest';
import { h } from 'preact';
import { render, cleanup, act } from '@testing-library/preact';
import type { LocalAutomationNotifySessionEvent } from '@shared/local-automation.js';
import type { PcAppLocalAutomationBridge } from '../../src/native-platform.js';
import { useLocalAutomationNotifySession } from '../../src/hooks/useLocalAutomationNotifySession.js';

function Harness(props: {
  bridge: PcAppLocalAutomationBridge | null;
  getWsClient: (serverId?: string | null) => { sendSessionMessage: (session: string, text: string) => boolean } | null;
  getActiveServerId: () => string | null;
  getActiveSession: () => string | null;
}) {
  useLocalAutomationNotifySession({
    bridgeOverride: props.bridge,
    getWsClient: props.getWsClient,
    getActiveServerId: props.getActiveServerId,
    getActiveSession: props.getActiveSession,
  });
  return h('div', null, 'ok');
}

function makeBridge() {
  let listener: ((payload: LocalAutomationNotifySessionEvent) => void) | null = null;
  const unsub = vi.fn();
  const bridge: PcAppLocalAutomationBridge = {
    onNotifySession: vi.fn((cb) => {
      listener = cb;
      return unsub;
    }),
  };
  return {
    bridge,
    emit: (payload: LocalAutomationNotifySessionEvent) => {
      listener?.(payload);
    },
    unsub,
  };
}

describe('useLocalAutomationNotifySession', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('routes explicit serverId and sessionName to the matching WS client', () => {
    const { bridge, emit, unsub } = makeBridge();
    const targetWs = { sendSessionMessage: vi.fn(() => true) };
    const activeWs = { sendSessionMessage: vi.fn(() => true) };
    const getWsClient = vi.fn((sid?: string | null) => (sid === 'srv-target' ? targetWs : activeWs));

    const { unmount } = render(h(Harness, {
      bridge,
      getWsClient,
      getActiveServerId: () => 'srv-active',
      getActiveSession: () => 'deck_active',
    }));

    act(() => {
      emit({ serverId: 'srv-target', sessionName: 'deck_target', message: 'matched keyword' });
    });

    expect(getWsClient).toHaveBeenCalledWith('srv-target');
    expect(targetWs.sendSessionMessage).toHaveBeenCalledWith('deck_target', 'matched keyword');
    expect(activeWs.sendSessionMessage).not.toHaveBeenCalled();

    unmount();
    expect(unsub).toHaveBeenCalledTimes(1);
  });

  it('falls back to active server and active session when omitted', () => {
    const { bridge, emit } = makeBridge();
    const activeWs = { sendSessionMessage: vi.fn(() => true) };
    const getWsClient = vi.fn((sid?: string | null) => (sid === 'srv-active' ? activeWs : null));

    render(h(Harness, {
      bridge,
      getWsClient,
      getActiveServerId: () => 'srv-active',
      getActiveSession: () => 'deck_active',
    }));

    act(() => {
      emit({ message: 'fallback message' });
    });

    expect(activeWs.sendSessionMessage).toHaveBeenCalledWith('deck_active', 'fallback message');
  });

  it('no-ops gracefully when disconnected, message empty, or bridge absent', () => {
    const { bridge, emit } = makeBridge();
    const getWsClient = vi.fn(() => null);

    render(h(Harness, {
      bridge,
      getWsClient,
      getActiveServerId: () => 'srv-active',
      getActiveSession: () => 'deck_active',
    }));

    act(() => {
      emit({ serverId: 'srv-offline', sessionName: 'deck_x', message: 'hello' });
      emit({ message: '   ' });
    });

    expect(getWsClient).toHaveBeenCalledTimes(1);
    expect(getWsClient).toHaveBeenCalledWith('srv-offline');

    // Also renders cleanly when bridge is null (non-PC-App browser)
    cleanup();
    render(h(Harness, {
      bridge: null,
      getWsClient,
      getActiveServerId: () => null,
      getActiveSession: () => null,
    }));
  });
});
