/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveControlSessionHub } from '../src/lib/live-control/session-hub.js';
import { liveControlFleetRegistry } from '../src/lib/live-control/fleet-registry.js';
import { liveControlBrainBridge } from '../src/lib/live-control/brain-bridge.js';

vi.mock('../src/api/live-control.js', () => ({
  getLiveControlConfig: vi.fn(async () => ({ ok: true, activeProfileId: null, profiles: [] })),
  saveLiveControlConfig: vi.fn(async () => ({ ok: true, activeProfileId: null, profiles: [] })),
  invokeLiveControlComputerUse: vi.fn(),
}));

describe('LiveControlSessionHub mutually exclusive mode switching', () => {
  afterEach(() => {
    liveControlFleetRegistry.resetAccountState();
    liveControlBrainBridge.clearPinnedChatSession();
  });

  it('rebinds in place during an active chat call without clearing live media mode or callId', () => {
    const hub = new LiveControlSessionHub();
    liveControlBrainBridge.registerHost({
      getCurrentScope: () => ({
        accountScope: 'acct',
        serverId: 'srv1',
        externalRelayOrigin: null,
        accountUserId: 'u1',
        shareTargetKey: 'owned',
      }),
      getSessions: () => [
        { name: 'deck_a', state: 'idle', label: 'Session A' },
        { name: 'deck_b', state: 'idle', label: 'Session B' },
      ],
      getActiveSessionName: () => 'deck_a',
      sendMessage: () => true,
      stopSession: () => true,
    });

    // Simulate active chat call on A with camera running.
    liveControlBrainBridge.pinChatSession('deck_a', 'Session A');
    liveControlFleetRegistry.patchState({
      open: true,
      entryContext: 'chat',
      viewMode: 'chat',
      connectionState: 'connected',
      chatMediaMode: 'camera',
      activeCallId: 'vc_keep_me',
    });

    const ok = hub.openChatCall('deck_b', 'Session B', null, { autoConnect: false });
    expect(ok).toBe(true);
    const cur = liveControlFleetRegistry.getState();
    expect(cur.boundChatSession?.sessionName).toBe('deck_b');
    expect(cur.chatMediaMode).toBe('camera');
    expect(cur.activeCallId).toBe('vc_keep_me');
  });

  it('clears chat pin when switching from chat to remote desktop dock so later dispatches target the active desktop session', () => {
    const sendMessage = vi.fn(() => true);
    const hub = new LiveControlSessionHub();
    liveControlBrainBridge.registerHost({
      getCurrentScope: () => ({
        accountScope: 'acct',
        serverId: 'srv1',
        externalRelayOrigin: null,
        accountUserId: 'u1',
        shareTargetKey: 'owned',
      }),
      getSessions: () => [
        { name: 'deck_old_chat', state: 'idle', label: 'Old Chat' },
        { name: 'deck_desktop_brain', state: 'idle', label: 'Desktop Brain' },
      ],
      getActiveSessionName: () => 'deck_desktop_brain',
      sendMessage,
      stopSession: () => true,
    });

    liveControlBrainBridge.pinChatSession('deck_old_chat', 'Old Chat');
    liveControlFleetRegistry.patchState({
      open: true,
      entryContext: 'chat',
      viewMode: 'chat',
      connectionState: 'idle',
    });

    hub.openDock('single', 'srv1', { entryContext: 'single_remote' });
    expect(liveControlBrainBridge.getPinnedChatSession()).toBeNull();
    expect(liveControlFleetRegistry.getState().entryContext).toBe('single_remote');

    liveControlBrainBridge.bindLiveSession({
      sessionEpoch: 1,
      isProviderReady: () => true,
      isSpeaking: () => false,
      isPlaybackActive: () => false,
      injectSpokenEvent: async () => true,
    });
    const dispatched = liveControlBrainBridge.dispatchToBrain({ instruction: 'Fix remote app' });
    expect(dispatched.ok).toBe(true);
    expect(dispatched.sessionName).toBe('deck_desktop_brain');
  });
});
