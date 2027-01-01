/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isSameBoundChatIdentity,
  LiveControlBrainBridge,
} from '../src/lib/live-control/brain-bridge.js';
import { createLiveControlBrainHostAdapter } from '../src/lib/live-control/brain-host-adapter.js';
import {
  __setTimelineCacheForTests,
  scopeCacheKey,
  scopeRelayServerId,
} from '../src/hooks/useTimeline.js';
import { getScopedTimelineEventsForChat } from '../src/lib/live-control/chat-history-bridge.js';
import { liveControlFleetRegistry } from '../src/lib/live-control/fleet-registry.js';
import { GeminiLiveControlProvider } from '../src/lib/live-control/providers/gemini-live.js';
import { OpenAiRealtimeLiveControlProvider } from '../src/lib/live-control/providers/openai-realtime.js';
import { MiniCpmOLiveControlProvider } from '../src/lib/live-control/providers/minicpm-o.js';
import { TIMELINE_MESSAGES } from '@shared/timeline-protocol.js';
import type { TimelineEvent } from '../src/ws-client.js';

function float32ToBase64(samples: Float32Array): string {
  const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

describe('Round 2 causal counterexamples for chat realtime voice/video', () => {
  afterEach(() => {
    vi.useRealTimers();
    liveControlFleetRegistry.resetAccountState();
  });

  it('AC3: resolves NUL-delimited relay cache keys and paginates via real sendTimelinePageRequest + onMessage', async () => {
    const relayOrigin = 'https://relay.example.com';
    const serverId = 'srv-relay-1';
    const sessionName = 'deck_relay_brain';
    const scopedServerId = scopeRelayServerId(serverId, relayOrigin);
    __setTimelineCacheForTests(scopeCacheKey(scopedServerId, sessionName), [
      {
        eventId: 'ev_cached_1',
        sessionId: sessionName,
        ts: 2000,
        seq: 2,
        epoch: 1,
        source: 'daemon',
        confidence: 'high',
        type: 'user.message',
        payload: { text: 'Recent cached turn' },
      } as TimelineEvent,
    ]);

    const found = getScopedTimelineEventsForChat({
      accountScope: 'acct-1',
      serverId,
      externalRelayOrigin: relayOrigin,
      accountUserId: 'u-relay',
      shareTargetKey: 'owned',
    }, sessionName);
    expect(found).toHaveLength(1);
    expect(found[0]?.payload.text).toBe('Recent cached turn');

    // Verify real WS paging protocol (sendTimelinePageRequest + onMessage) with dedup & char cap.
    const handlers = new Set<(msg: unknown) => void>();
    const fakeWs = {
      connected: true,
      sendSessionMessage: () => true,
      subSessionStop: () => {},
      sendSessionCommandUrgent: () => {},
      sendInput: () => {},
      supportsTimelineProtocolRevision: () => true,
      onMessage: (fn: (msg: unknown) => void) => {
        handlers.add(fn);
        return () => handlers.delete(fn);
      },
      sendTimelinePageRequest: (sName: string) => {
        const reqId = 'req-page-1';
        queueMicrotask(() => {
          for (const fn of handlers) {
            fn({
              type: TIMELINE_MESSAGES.PAGE,
              requestId: reqId,
              sessionName: sName,
              events: [
                {
                  eventId: 'ev_old_1',
                  sessionId: sName,
                  ts: 500,
                  seq: 1,
                  epoch: 1,
                  source: 'daemon',
                  confidence: 'high',
                  type: 'user.message',
                  payload: { text: 'Earlier turn ' + 'x'.repeat(2500) },
                },
                {
                  eventId: 'ev_old_1',
                  sessionId: sName,
                  ts: 500,
                  seq: 1,
                  epoch: 1,
                  source: 'daemon',
                  confidence: 'high',
                  type: 'user.message',
                  payload: { text: 'Duplicate older turn' },
                },
              ],
            });
          }
        });
        return reqId;
      },
    };

    const adapter = createLiveControlBrainHostAdapter({
      getAccountScope: () => 'acct-1',
      getAuthUserId: () => 'u-1',
      getActiveBoundTarget: () => ({ serverId, externalRelayOrigin: relayOrigin, accountUserId: null }),
      getSelectedServerId: () => serverId,
      getExternalRelayUserId: () => 'u-relay',
      getSessions: () => [{ name: sessionName, state: 'idle' }],
      getActiveSessionName: () => sessionName,
      getBoundWs: () => fakeWs as never,
    });
    const bridge = new LiveControlBrainBridge();
    bridge.registerHost(adapter);
    bridge.pinChatSession(sessionName, 'Relay Chat');
    const hist = await bridge.getSessionHistory({ limit: 5, before_ts: 1500 });
    expect(hist.ok).toBe(true);
    expect(hist.count).toBe(1);
    const turns = hist.turns as Array<{ text: string }>;
    expect(turns[0]?.text).toContain('Earlier turn');
    expect(handlers.size).toBe(0); // listener unsubscribed cleanly
  });

  it('AC4: preserves pre-call running state across connect bindLiveSession and speaks exactly once on idle', async () => {
    const injectSpokenEvent = vi.fn(async () => true);
    const bridge = new LiveControlBrainBridge();
    bridge.registerHost({
      getCurrentScope: () => ({ accountScope: 'a', serverId: 's1', externalRelayOrigin: null, accountUserId: 'u1' }),
      getSessions: () => [{ name: 'deck_busy', state: 'running', label: 'Busy' }],
      getActiveSessionName: () => 'deck_busy',
      sendMessage: () => true,
      stopSession: () => true,
    });
    bridge.pinChatSession('deck_busy', 'Busy');
    // Simulate cleanupSession during connect() followed by bindLiveSession with preservePinnedChatState=true.
    bridge.unbindLiveSession({ preservePinnedChatState: true });
    bridge.bindLiveSession({
      sessionEpoch: 1,
      isProviderReady: () => true,
      isSpeaking: () => false,
      isPlaybackActive: () => false,
      injectSpokenEvent,
    }, { preservePinnedChatState: true });

    bridge.ingestTimelineEvent({ type: 'assistant.text', sessionId: 'deck_busy', payload: { text: 'All tests passed' } }, {
      accountScope: 'a',
      serverId: 's1',
      externalRelayOrigin: null,
      accountUserId: 'u1',
    });
    bridge.ingestTimelineEvent({ type: 'session.state', sessionId: 'deck_busy', payload: { state: 'idle' } }, {
      accountScope: 'a',
      serverId: 's1',
      externalRelayOrigin: null,
      accountUserId: 'u1',
    });
    bridge.ingestTimelineEvent({ type: 'session.state', sessionId: 'deck_busy', payload: { state: 'idle' } }, {
      accountScope: 'a',
      serverId: 's1',
      externalRelayOrigin: null,
      accountUserId: 'u1',
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(injectSpokenEvent).toHaveBeenCalledTimes(1);
    expect(String((injectSpokenEvent.mock.calls[0] as unknown as [string])[0])).toContain('All tests passed');
  });

  it('AC3/4: distinguishes same-name sessions across different servers and updates provider context on rebind', async () => {
    expect(isSameBoundChatIdentity(
      { sessionName: 'deck_same', serverId: 'srv-1', shareTargetKey: 'owned' },
      { sessionName: 'deck_same', serverId: 'srv-2', shareTargetKey: 'owned' },
    )).toBe(false);

    const inits: Array<Record<string, unknown>> = [];
    class FakeWs {
      readyState = 1;
      listeners = new Map<string, Array<(ev?: unknown) => void>>();
      addEventListener(type: string, fn: (ev?: unknown) => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      send(raw: string) {
        const msg = JSON.parse(raw) as { type: string; payload?: Record<string, unknown> };
        if (msg.type === 'session.init' && msg.payload) {
          inits.push(msg.payload);
          queueMicrotask(() => {
            for (const fn of this.listeners.get('message') ?? []) {
              fn({ data: JSON.stringify({ type: 'session.created' }) });
            }
          });
        }
      }
      resetUpstream() { return true; }
      close() { this.readyState = 3; }
      open() { for (const fn of this.listeners.get('open') ?? []) fn(); }
    }
    const ws = new FakeWs();
    const provider = new MiniCpmOLiveControlProvider({
      createWebSocket: () => {
        queueMicrotask(() => ws.open());
        return ws as unknown as WebSocket;
      },
    });
    await provider.connect({
      config: {
        id: 'p', name: 'M', provider: 'minicpm-o', endpointUrl: 'ws://127.0.0.1:8080/v1/realtime',
        model: 'm', voice: null, speed: null, hasApiKey: false, maskedApiKey: null,
        extraConfig: { rollingReleaseDelayMs: 0 },
      },
      visionSource: { id: 'n', start: () => {}, stop: () => {}, subscribe: () => () => {} } as never,
      executor: { executeTool: async () => ({}), stopActions: async () => {} },
      tools: [],
      inputModeOverride: 'audio',
      systemPromptOverride: 'PROMPT_SESSION_A',
      initialContextSummary: 'SEED_SESSION_A',
    });

    // Preserve pre-switch buffered PCM across mode_switch!
    const prePcm = float32ToBase64(new Float32Array([0.25, 0.5, 0.75]));
    await provider.sendAudioChunk(prePcm, 16_000);
    provider.updateChatContext({
      systemPromptOverride: 'PROMPT_SESSION_B',
      initialContextSummary: 'SEED_SESSION_B',
    });
    provider.setInputMode('multimodal');
    await new Promise((r) => setTimeout(r, 25));

    expect(inits).toHaveLength(2);
    const secondSystem = JSON.stringify(inits[1]?.system);
    expect(secondSystem).toContain('PROMPT_SESSION_B');
    expect(secondSystem).toContain('SEED_SESSION_B');
    expect(secondSystem).not.toContain('PROMPT_SESSION_A');
    expect(secondSystem).not.toContain('SEED_SESSION_A');
    // Buffered audio retained across mode_switch (3 samples = 12 bytes)
    expect((provider as unknown as { bufferedAudioLen: number }).bufferedAudioLen).toBe(3);
    await provider.disconnect();
  });

  it('AC4/5: Gemini records input/output transcription and OpenAI sendSpokenEvent requests response.create', async () => {
    const geminiSent: Array<Record<string, unknown>> = [];
    const geminiTranscripts: Array<{ role: string; text: string; final: boolean }> = [];
    class GeminiWs {
      readyState = 1;
      listeners = new Map<string, Array<(ev?: unknown) => void>>();
      addEventListener(type: string, fn: (ev?: unknown) => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      send(raw: string) {
        geminiSent.push(JSON.parse(raw) as Record<string, unknown>);
        if (geminiSent.length === 1) {
          queueMicrotask(() => this.emit({ setupComplete: {} }));
        }
      }
      emit(data: Record<string, unknown>) {
        for (const fn of this.listeners.get('message') ?? []) {
          fn({ data: JSON.stringify(data) });
        }
      }
      close() { this.readyState = 3; }
      open() { for (const fn of this.listeners.get('open') ?? []) fn(); }
    }
    const gWs = new GeminiWs();
    const gProvider = new GeminiLiveControlProvider({
      createWebSocket: () => {
        queueMicrotask(() => gWs.open());
        return gWs as unknown as WebSocket;
      },
    });
    await gProvider.connect({
      config: {
        id: 'g', name: 'G', provider: 'gemini-live', endpointUrl: 'wss://example.com/ws',
        model: 'gemini-2.5-flash', voice: null, speed: null, hasApiKey: false, maskedApiKey: null, extraConfig: null,
      },
      visionSource: { id: 'n', start: () => {}, stop: () => {}, subscribe: () => () => {} } as never,
      executor: { executeTool: async () => ({}), stopActions: async () => {} },
      tools: [],
      systemPromptOverride: 'CHAT_PROMPT',
      events: {
        onTranscript: (role, text, final) => geminiTranscripts.push({ role, text, final }),
      },
    });
    expect((geminiSent[0]?.setup as Record<string, unknown>)?.inputAudioTranscription).toEqual({});
    expect((geminiSent[0]?.setup as Record<string, unknown>)?.outputAudioTranscription).toEqual({});
    gWs.emit({ serverContent: { inputTranscription: { text: 'Hello Gemini' } } });
    gWs.emit({ serverContent: { outputTranscription: { text: 'Hi user!' } } });
    gWs.emit({ serverContent: { turnComplete: true } });
    await new Promise((r) => setTimeout(r, 15));
    expect(geminiTranscripts.some((t) => t.role === 'user' && t.text === 'Hello Gemini')).toBe(true);
    expect(geminiTranscripts.some((t) => t.role === 'assistant' && t.text === 'Hi user!')).toBe(true);
    await gProvider.disconnect();

    const oaiSent: Array<Record<string, unknown>> = [];
    class OaiWs {
      readyState = 1;
      listeners = new Map<string, Array<(ev?: unknown) => void>>();
      addEventListener(type: string, fn: (ev?: unknown) => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      send(raw: string) {
        const msg = JSON.parse(raw) as Record<string, unknown>;
        oaiSent.push(msg);
        if (msg.type === 'session.update') {
          queueMicrotask(() => {
            for (const fn of this.listeners.get('message') ?? []) {
              fn({ data: JSON.stringify({ type: 'session.updated' }) });
            }
          });
        }
      }
      close() { this.readyState = 3; }
      open() { for (const fn of this.listeners.get('open') ?? []) fn(); }
    }
    const oWs = new OaiWs();
    const oProvider = new OpenAiRealtimeLiveControlProvider({
      createWebSocket: () => {
        queueMicrotask(() => oWs.open());
        return oWs as unknown as WebSocket;
      },
    });
    await oProvider.connect({
      config: {
        id: 'o', name: 'O', provider: 'openai-realtime', endpointUrl: 'wss://example.com/rt',
        model: 'gpt-realtime', voice: null, speed: null, hasApiKey: false, maskedApiKey: null, extraConfig: null,
      },
      visionSource: { id: 'n', start: () => {}, stop: () => {}, subscribe: () => () => {} } as never,
      executor: { executeTool: async () => ({}), stopActions: async () => {} },
      tools: [],
      systemPromptOverride: 'CHAT_PROMPT',
    });
    expect(JSON.stringify(oaiSent[0])).toContain('gpt-4o-mini-transcribe');
    await oProvider.sendText('context only');
    expect(oaiSent.filter((m) => m.type === 'response.create')).toHaveLength(0);
    await oProvider.sendSpokenEvent('Task done');
    expect(oaiSent.filter((m) => m.type === 'response.create')).toHaveLength(1);
    await oProvider.disconnect();
  });

  it('AC5: does not inherit read-only role when pinned owned session hangs up, and retries offline summaries on reconnect', () => {
    let wsOnline = false;
    const sentPayloads: string[] = [];
    const adapter = createLiveControlBrainHostAdapter<{ kind: 'server' | 'session'; id: string }>({
      getAccountScope: () => 'acct-own',
      getAuthUserId: () => 'u-own',
      // Simulate user having switched to a read-only shared tab B while hanging up owned A!
      getActiveBoundTarget: () => ({
        serverId: 'srv-ro',
        externalRelayOrigin: null,
        accountUserId: null,
        shareTarget: { kind: 'session', id: 'ro-b' },
      }),
      getSelectedServerId: () => 'srv-ro',
      getShareTargetKey: (t) => t.id,
      isReadOnlyShareTarget: () => true,
      canWriteVoiceSummaryTarget: (t) => t?.kind === 'server',
      getSessions: () => [{ name: 'deck_owned_a', state: 'idle' }],
      getActiveSessionName: () => 'deck_owned_a',
      getBoundWs: (serverId) => serverId === 'srv-own'
        ? {
            connected: wsOnline,
            sendSessionMessage: () => true,
            subSessionStop: () => {},
            sendSessionCommandUrgent: () => {},
            sendInput: () => {},
            sendLiveControlVoiceSummary: (sName, payload) => {
              if (!wsOnline) return false;
              sentPayloads.push(`${sName}:${payload.callId}`);
              return true;
            },
          }
        : null,
    });

    const bridge = new LiveControlBrainBridge();
    bridge.registerHost(adapter);
    bridge.pinChatSession('deck_owned_a', 'Owned A', {
      accountScope: 'acct-own',
      serverId: 'srv-own',
      externalRelayOrigin: null,
      accountUserId: 'u-own',
      shareTargetKey: 'owned',
      routing: {
        serverId: 'srv-own',
        externalRelayOrigin: null,
        accountUserId: null,
        shareTarget: null,
        isShare: false,
      },
    });

    const sentOffline = bridge.sendVoiceSummaryOnHangup({
      callId: 'vc_offline_1',
      startedAt: 1000,
      endedAt: 5000,
      dispatchCount: 0,
      usedMediaModes: ['audio'],
      transcript: [{ id: 't1', role: 'user', text: 'Save me', final: true, timestamp: 2000 }],
    });
    expect(sentOffline).toBe(false);
    expect(bridge.getPendingVoiceSummaryCount()).toBe(1);

    wsOnline = true;
    const flushed = bridge.flushPendingVoiceSummaries();
    expect(flushed).toBe(1);
    expect(sentPayloads).toEqual(['deck_owned_a:vc_offline_1']);
    expect(bridge.getPendingVoiceSummaryCount()).toBe(0);

    // Account reset clears pending summaries cleanly.
    bridge.clearPendingVoiceSummariesForAccountReset();
    expect(bridge.getPendingVoiceSummaryCount()).toBe(0);
  });
});
