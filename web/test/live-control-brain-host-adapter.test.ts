import { describe, expect, it, vi } from 'vitest';
import { LiveControlBrainBridge } from '../src/lib/live-control/brain-bridge.js';
import {
  buildLiveControlBrainEventScope,
  createLiveControlBrainHostAdapter,
  type LiveControlBoundTargetSnapshot,
  type LiveControlBoundWsClient,
} from '../src/lib/live-control/brain-host-adapter.js';

interface TestShareTarget {
  id: string;
}

function fakeScopeKey(baseUrl: string, authUserId: string, accountUserIdOverride: string | null): string {
  return `${baseUrl}#${authUserId}#${accountUserIdOverride ?? ''}`;
}

function fakePoolKey(
  baseUrl: string,
  authUserId: string,
  relayOrigin: string | null,
  relayUserId: string | null,
  accountUserIdOverride: string | null,
  serverId: string,
  shareTarget: TestShareTarget | null,
): string {
  const acct = relayOrigin
    ? fakeScopeKey(relayOrigin, relayUserId ?? '', null)
    : fakeScopeKey(baseUrl, authUserId, accountUserIdOverride);
  const shareTok = !relayOrigin && shareTarget ? `share:${shareTarget.id}` : 'owned';
  return `${acct}|${serverId}|${shareTok}`;
}

function makeWs() {
  return {
    connected: true,
    sendSessionMessage: vi.fn(() => true),
    subSessionStop: vi.fn(),
    sendSessionCommandUrgent: vi.fn(),
    sendInput: vi.fn(),
  } satisfies LiveControlBoundWsClient;
}

describe('createLiveControlBrainHostAdapter', () => {
  it('routes primary owned servers using raw null accountUserId (site#u#) while keeping logical userId for whitelist matching', () => {
    const baseUrl = 'https://im.codes';
    const authUserId = 'u1';
    const primaryWs = makeWs();
    const companionWs = makeWs();

    const pool = new Map<string, LiveControlBoundWsClient>([
      [fakePoolKey(baseUrl, authUserId, null, null, null, 'srv-a', null), primaryWs],
      [fakePoolKey(baseUrl, authUserId, null, null, 'comp1', 'srv-a', null), companionWs],
    ]);

    let activeTarget: LiveControlBoundTargetSnapshot<TestShareTarget> = {
      serverId: 'srv-a',
      externalRelayOrigin: null,
      accountUserId: null, // primary owned server override is null
      shareTarget: null,
    };

    const bridge = new LiveControlBrainBridge();
    bridge.registerHost(createLiveControlBrainHostAdapter<TestShareTarget>({
      getAccountScope: () => `${baseUrl}|${authUserId}`,
      getAuthUserId: () => authUserId,
      getActiveBoundTarget: () => activeTarget,
      getSelectedServerId: () => activeTarget.serverId,
      getShareTargetKey: (st) => st.id,
      getSessions: () => [{ name: 'deck_proj_brain', project: 'proj', state: 'idle', runtimeType: 'transport', agentType: 'agy-sdk' }],
      getActiveSessionName: () => 'deck_proj_brain',
      getBoundWs: (serverId, opts) => {
        if (!serverId) return null;
        const relay = opts?.externalRelayOrigin ?? null;
        const share = opts?.isShare === false ? null : (opts?.shareTarget ?? null);
        // Intentionally strict: matches exact pool key so backfilling u1 -> site#u1#u1 returns null!
        const key = fakePoolKey(baseUrl, authUserId, relay, null, opts?.accountUserId ?? null, serverId, share);
        return pool.get(key) ?? null;
      },
    }));

    const spoken: string[] = [];
    bridge.bindLiveSession({
      sessionEpoch: 1,
      isProviderReady: () => true,
      isSpeaking: () => false,
      isPlaybackActive: () => false,
      injectSpokenEvent: async (text) => {
        spoken.push(text);
        return true;
      },
    });

    const dispatched = bridge.dispatchToBrain({ instruction: 'Run primary check', session_name: 'deck_proj_brain' });
    expect(dispatched.ok).toBe(true);
    expect(primaryWs.sendSessionMessage).toHaveBeenCalledWith('deck_proj_brain', 'Run primary check');
    expect(companionWs.sendSessionMessage).not.toHaveBeenCalled();

    // Events from companion with identical sessionName must be ignored.
    bridge.ingestSessionEvent({
      type: 'idle',
      sessionName: 'deck_proj_brain',
      ...buildLiveControlBrainEventScope({
        accountScope: `${baseUrl}|${authUserId}`,
        serverId: 'srv-a',
        externalRelayOrigin: null,
        rawAccountUserId: 'comp1',
        authUserId,
      }),
      text: 'Wrong companion completion',
    });
    expect(bridge.queryTaskStatus({ task_ref: dispatched.taskRef }).status).toBe('dispatched');

    // Switch active tab to companion server — stopping original task MUST still hit primaryWs (site#u1#).
    activeTarget = {
      serverId: 'srv-a',
      externalRelayOrigin: null,
      accountUserId: 'comp1',
      shareTarget: null,
    };
    const stopped = bridge.stopTask({ task_ref: dispatched.taskRef });
    expect(stopped.ok).toBe(true);
    expect(primaryWs.sendSessionCommandUrgent).toHaveBeenCalledWith('cancel', { sessionName: 'deck_proj_brain' });
    expect(companionWs.sendSessionCommandUrgent).not.toHaveBeenCalled();
  });

  it('isolates share targets and external relays across identical session names', () => {
    const baseUrl = 'https://im.codes';
    const authUserId = 'u1';
    const share1Ws = makeWs();
    const share2Ws = makeWs();
    const relayWs = makeWs();
    const ownedWs = makeWs();

    const pool = new Map<string, LiveControlBoundWsClient>([
      [fakePoolKey(baseUrl, authUserId, null, null, null, 'srv-a', { id: 's1' }), share1Ws],
      [fakePoolKey(baseUrl, authUserId, null, null, null, 'srv-a', { id: 's2' }), share2Ws],
      [fakePoolKey(baseUrl, authUserId, null, null, null, 'srv-a', null), ownedWs],
      [fakePoolKey(baseUrl, authUserId, 'https://relay.example', 'r-user', null, 'srv-a', null), relayWs],
    ]);

    let activeTarget: LiveControlBoundTargetSnapshot<TestShareTarget> = {
      serverId: 'srv-a',
      externalRelayOrigin: null,
      accountUserId: null,
      shareTarget: { id: 's1' },
    };

    const bridge = new LiveControlBrainBridge();
    bridge.registerHost(createLiveControlBrainHostAdapter<TestShareTarget>({
      getAccountScope: () => `${baseUrl}|${authUserId}`,
      getAuthUserId: () => authUserId,
      getActiveBoundTarget: () => activeTarget,
      getSelectedServerId: () => activeTarget.serverId,
      getExternalRelayUserId: (origin) => (origin === 'https://relay.example' ? 'r-user' : null),
      getShareTargetKey: (st) => st.id,
      getSessions: () => [{ name: 'deck_same_brain', project: 'same', state: 'idle', runtimeType: 'transport', agentType: 'agy-sdk' }],
      getActiveSessionName: () => 'deck_same_brain',
      getBoundWs: (serverId, opts) => {
        if (!serverId) return null;
        const relay = opts?.externalRelayOrigin ?? null;
        const share = opts?.isShare === false ? null : (opts?.shareTarget ?? null);
        const key = fakePoolKey(baseUrl, authUserId, relay, relay ? 'r-user' : null, opts?.accountUserId ?? null, serverId, share);
        return pool.get(key) ?? null;
      },
    }));

    bridge.bindLiveSession({
      sessionEpoch: 1,
      isProviderReady: () => true,
      isSpeaking: () => false,
      isPlaybackActive: () => false,
      injectSpokenEvent: async () => true,
    });

    const dShare = bridge.dispatchToBrain({ instruction: 'Run share task', session_name: 'deck_same_brain' });
    expect(dShare.ok).toBe(true);
    expect(share1Ws.sendSessionMessage).toHaveBeenCalledTimes(1);

    // Identical sessionName from owned or share:s2 must NOT update share:s1 task.
    bridge.ingestSessionEvent({
      type: 'idle',
      sessionName: 'deck_same_brain',
      ...buildLiveControlBrainEventScope({
        accountScope: `${baseUrl}|${authUserId}`,
        serverId: 'srv-a',
        externalRelayOrigin: null,
        rawAccountUserId: null,
        authUserId,
        shareTarget: { id: 's2' },
        getShareTargetKey: (st) => st.id,
      }),
      text: 'Leak from s2',
    });
    bridge.ingestSessionEvent({
      type: 'idle',
      sessionName: 'deck_same_brain',
      ...buildLiveControlBrainEventScope({
        accountScope: `${baseUrl}|${authUserId}`,
        serverId: 'srv-a',
        externalRelayOrigin: null,
        rawAccountUserId: null,
        authUserId,
        shareTarget: null,
        getShareTargetKey: (st) => st.id,
      }),
      text: 'Leak from owned',
    });
    expect(bridge.queryTaskStatus({ task_ref: dShare.taskRef }).status).toBe('dispatched');

    // Switch to external relay, stop share task -> MUST still hit share1Ws.
    activeTarget = {
      serverId: 'srv-a',
      externalRelayOrigin: 'https://relay.example',
      accountUserId: null,
      shareTarget: null,
    };
    const stopShare = bridge.stopTask({ task_ref: dShare.taskRef });
    expect(stopShare.ok).toBe(true);
    expect(share1Ws.sendSessionCommandUrgent).toHaveBeenCalledTimes(1);
    expect(relayWs.sendSessionCommandUrgent).not.toHaveBeenCalled();

    // Dispatch on external relay -> routes with raw accountUserId=null, logical relay user='r-user'.
    const dRelay = bridge.dispatchToBrain({ instruction: 'Run relay task', session_name: 'deck_same_brain' });
    expect(dRelay.ok).toBe(true);
    expect(relayWs.sendSessionMessage).toHaveBeenCalledWith('deck_same_brain', 'Run relay task');

    // Switch back to owned, stop relay task -> MUST hit relayWs.
    activeTarget = { serverId: 'srv-a', externalRelayOrigin: null, accountUserId: null, shareTarget: null };
    expect(bridge.stopTask({ task_ref: dRelay.taskRef }).ok).toBe(true);
    expect(relayWs.sendSessionCommandUrgent).toHaveBeenCalledTimes(1);
    expect(ownedWs.sendSessionCommandUrgent).not.toHaveBeenCalled();
  });
});
