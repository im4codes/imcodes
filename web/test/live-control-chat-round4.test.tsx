/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveControlBrainBridge, type BrainTargetScope } from '../src/lib/live-control/brain-bridge.js';
import { liveControlFleetRegistry } from '../src/lib/live-control/fleet-registry.js';

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

describe('Round 4 causal counterexamples for AC4 handshake merge & cross-server isolation', () => {
  afterEach(() => {
    liveControlFleetRegistry.resetAccountState();
  });

  it('speaks handshake idle report and clears busy even when getSessions list is still stale running', async () => {
    const injectSpokenEvent = vi.fn(async () => true);
    const scopeA: BrainTargetScope = {
      accountScope: 'acct-r4',
      serverId: 'srv-a',
      externalRelayOrigin: null,
      accountUserId: 'u-1',
      shareTargetKey: 'owned',
    };
    const bridge = new LiveControlBrainBridge();
    bridge.registerHost({
      getCurrentScope: () => scopeA,
      // Intentionally stale: session list still says running after real idle event arrived!
      getSessions: () => [{ name: 'deck_sub_r4', state: 'running', isSub: true, label: 'Sub R4' }],
      getActiveSessionName: () => 'deck_sub_r4',
      sendMessage: () => true,
      stopSession: () => true,
    });

    bridge.pinChatSession('deck_sub_r4', 'Sub R4', scopeA);
    bridge.unbindLiveSession({ preservePinnedChatState: true });
    bridge.beginChatConnectWatch(1);

    bridge.ingestTimelineEvent({ type: 'assistant.text', sessionId: 'deck_sub_r4', payload: { text: 'Stale-list finish' } }, scopeA);
    bridge.ingestTimelineEvent({ type: 'session.state', sessionId: 'deck_sub_r4', payload: { state: 'idle' } }, scopeA);

    bridge.bindLiveSession({
      sessionEpoch: 1,
      isProviderReady: () => true,
      isSpeaking: () => false,
      isPlaybackActive: () => false,
      injectSpokenEvent,
    }, { preservePinnedChatState: true });

    await flushMicrotasks();
    expect(liveControlFleetRegistry.getState().chatBoundSessionBusy).toBe(false);
    expect(injectSpokenEvent).toHaveBeenCalledTimes(1);
    expect(String((injectSpokenEvent.mock.calls[0] as unknown as [string])[0])).toContain('Stale-list finish');
  });

  it('keeps busy=true and does not fabricate completion when switching to a different server tab missing the pinned session', async () => {
    const injectSpokenEvent = vi.fn(async () => true);
    const scopeA: BrainTargetScope = {
      accountScope: 'acct-r4',
      serverId: 'srv-a',
      externalRelayOrigin: null,
      accountUserId: 'u-1',
      shareTargetKey: 'owned',
    };
    const scopeB: BrainTargetScope = {
      accountScope: 'acct-r4',
      serverId: 'srv-b',
      externalRelayOrigin: null,
      accountUserId: 'u-1',
      shareTargetKey: 'owned',
    };
    let currentScope = scopeA;
    const bridge = new LiveControlBrainBridge();
    bridge.registerHost({
      getCurrentScope: () => currentScope,
      getSessions: () => currentScope.serverId === 'srv-a'
        ? [{ name: 'deck_a_work', state: 'running', label: 'A Work' }]
        : [{ name: 'deck_b_other', state: 'idle', label: 'B Other' }],
      getActiveSessionName: () => currentScope.serverId === 'srv-a' ? 'deck_a_work' : 'deck_b_other',
      sendMessage: () => true,
      stopSession: () => true,
    });

    bridge.pinChatSession('deck_a_work', 'A Work', scopeA);
    bridge.unbindLiveSession({ preservePinnedChatState: true });
    bridge.beginChatConnectWatch(1);

    // User switches tab to server B without rebinding while A is still running with no terminal event.
    currentScope = scopeB;
    bridge.bindLiveSession({
      sessionEpoch: 1,
      isProviderReady: () => true,
      isSpeaking: () => false,
      isPlaybackActive: () => false,
      injectSpokenEvent,
    }, { preservePinnedChatState: true });

    await flushMicrotasks();
    expect(liveControlFleetRegistry.getState().chatBoundSessionBusy).toBe(true);
    expect(injectSpokenEvent).not.toHaveBeenCalled();
  });

  it('preserves pending idle report while restoring busy=true when a second task starts during handshake', async () => {
    const injectSpokenEvent = vi.fn(async () => true);
    const scopeA: BrainTargetScope = {
      accountScope: 'acct-r4',
      serverId: 'srv-a',
      externalRelayOrigin: null,
      accountUserId: 'u-1',
      shareTargetKey: 'owned',
    };
    const bridge = new LiveControlBrainBridge();
    bridge.registerHost({
      getCurrentScope: () => scopeA,
      getSessions: () => [{ name: 'deck_rerun', state: 'running', label: 'Rerun' }],
      getActiveSessionName: () => 'deck_rerun',
      sendMessage: () => true,
      stopSession: () => true,
    });

    bridge.pinChatSession('deck_rerun', 'Rerun', scopeA);
    bridge.unbindLiveSession({ preservePinnedChatState: true });
    bridge.beginChatConnectWatch(1);

    bridge.ingestTimelineEvent({ type: 'assistant.text', sessionId: 'deck_rerun', payload: { text: 'First run finished' } }, scopeA);
    bridge.ingestTimelineEvent({ type: 'session.state', sessionId: 'deck_rerun', payload: { state: 'idle' } }, scopeA);
    bridge.ingestTimelineEvent({ type: 'session.state', sessionId: 'deck_rerun', payload: { state: 'running' } }, scopeA);

    bridge.bindLiveSession({
      sessionEpoch: 1,
      isProviderReady: () => true,
      isSpeaking: () => false,
      isPlaybackActive: () => false,
      injectSpokenEvent,
    }, { preservePinnedChatState: true });

    await flushMicrotasks();
    expect(liveControlFleetRegistry.getState().chatBoundSessionBusy).toBe(true);
    expect(injectSpokenEvent).toHaveBeenCalledTimes(1);
    expect(String((injectSpokenEvent.mock.calls[0] as unknown as [string])[0])).toContain('First run finished');
  });

  it('isolates dispatch count, voice context, busy flag, idle, and error when rebound to a same-name session on another server', async () => {
    const sentMessages: Array<{ serverId: string; text: string }> = [];
    const spokenReports: string[] = [];
    const scopeA: BrainTargetScope = {
      accountScope: 'acct-r4',
      serverId: 'srv-a',
      externalRelayOrigin: null,
      accountUserId: 'u-1',
      shareTargetKey: 'owned',
    };
    const scopeB: BrainTargetScope = {
      accountScope: 'acct-r4',
      serverId: 'srv-b',
      externalRelayOrigin: null,
      accountUserId: 'u-1',
      shareTargetKey: 'owned',
    };
    let activeScope = scopeA;
    const bridge = new LiveControlBrainBridge();
    bridge.registerHost({
      getCurrentScope: () => activeScope,
      getSessions: () => [{ name: 'deck_same', state: 'idle', label: 'Same' }],
      getActiveSessionName: () => 'deck_same',
      sendMessage: (_name, text, scope) => {
        sentMessages.push({ serverId: scope?.serverId ?? 'missing', text });
        return true;
      },
      stopSession: () => true,
    });

    bridge.bindLiveSession({
      sessionEpoch: 1,
      isProviderReady: () => true,
      isSpeaking: () => false,
      isPlaybackActive: () => false,
      injectSpokenEvent: async (text) => {
        spokenReports.push(text);
        return true;
      },
    });

    // Pin A and dispatch one task on A.
    bridge.pinChatSession('deck_same', 'Same A', scopeA);
    liveControlFleetRegistry.patchState({
      transcript: [{ id: 't1', role: 'user', text: 'Private context from A', final: true, timestamp: Date.now() }],
    });
    const dispatchA = bridge.dispatchToBrain({ instruction: 'Run on A' });
    expect(dispatchA.ok).toBe(true);
    expect(bridge.getPinnedChatDispatchCount()).toBe(1);
    expect(sentMessages[0]?.text).toContain('Private context from A');

    // Rebind to same-name session on server B.
    activeScope = scopeB;
    bridge.pinChatSession('deck_same', 'Same B', scopeB);
    expect(bridge.getPinnedChatDispatchCount()).toBe(0);

    // Passive running on B sets B busy.
    bridge.ingestTimelineEvent({ type: 'session.state', sessionId: 'deck_same', payload: { state: 'running' } }, scopeB);
    expect(liveControlFleetRegistry.getState().chatBoundSessionBusy).toBe(true);

    // Old task A ending with idle OR error must NOT clear B's busy state!
    bridge.ingestTimelineEvent({ type: 'session.state', sessionId: 'deck_same', payload: { state: 'idle', text: 'A finished' } }, scopeA);
    await flushMicrotasks();
    expect(liveControlFleetRegistry.getState().chatBoundSessionBusy).toBe(true);

    // Dispatch explicitly to server A's same-name session while pinned to B -> must NOT bump B's dispatch count or leak B voice context!
    activeScope = scopeA;
    liveControlFleetRegistry.patchState({
      transcript: [{ id: 't2', role: 'user', text: 'Private context from B', final: true, timestamp: Date.now() }],
    });
    const dispatchA2 = bridge.dispatchToBrain({ instruction: 'Second on A', session_name: 'deck_same' });
    expect(dispatchA2.ok).toBe(true);
    expect(dispatchA2.serverId).toBe('srv-a');
    expect(bridge.getPinnedChatDispatchCount()).toBe(0);
    expect(sentMessages[1]?.text).not.toContain('Private context from B');

    // Error on tracked task A must NOT clear B's busy flag!
    bridge.ingestTimelineEvent({ type: 'session.state', sessionId: 'deck_same', payload: { state: 'error', error: 'A crashed' } }, scopeA);
    await flushMicrotasks();
    expect(liveControlFleetRegistry.getState().chatBoundSessionBusy).toBe(true);

    // Now B itself finishes -> clears busy flag and speaks B's completion report exactly once!
    bridge.ingestTimelineEvent({ type: 'assistant.text', sessionId: 'deck_same', payload: { text: 'B finished cleanly' } }, scopeB);
    bridge.ingestTimelineEvent({ type: 'session.state', sessionId: 'deck_same', payload: { state: 'idle' } }, scopeB);
    await flushMicrotasks();
    expect(liveControlFleetRegistry.getState().chatBoundSessionBusy).toBe(false);
    expect(spokenReports.some((r) => r.includes('B finished cleanly'))).toBe(true);
    const bCountBeforeDup = spokenReports.filter((r) => r.includes('B finished cleanly')).length;
    bridge.ingestTimelineEvent({ type: 'session.state', sessionId: 'deck_same', payload: { state: 'idle' } }, scopeB);
    await flushMicrotasks();
    expect(spokenReports.filter((r) => r.includes('B finished cleanly'))).toHaveLength(bCountBeforeDup);
    expect(bCountBeforeDup).toBe(1);
  });
});
