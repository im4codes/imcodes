/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/preact';
import {
  buildChatHistorySeedSummary,
  buildVoiceDiscussionContext,
  sanitizeChatTextForRealtime,
} from '../src/lib/live-control/chat-history-bridge.js';
import {
  buildLiveControlToolSchemas,
  LIVE_CONTROL_TOOLS,
} from '@shared/live-control.js';
import {
  LIVE_CONTROL_VOICE_SUMMARY_TIMELINE_EVENT,
  buildVoiceCallSummaryPayload,
} from '@shared/live-control-voice-summary.js';
import { LiveControlBrainBridge } from '../src/lib/live-control/brain-bridge.js';
import { liveControlFleetRegistry } from '../src/lib/live-control/fleet-registry.js';
import { MiniCpmOLiveControlProvider } from '../src/lib/live-control/providers/minicpm-o.js';
import { LiveVoiceSummaryCard } from '../src/components/LiveVoiceSummaryCard.js';
import { LiveChatVoiceTrigger } from '../src/components/LiveChatVoiceTrigger.js';
import type { TimelineEvent } from '../src/ws-client.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

describe('chat realtime voice/video bridge, provider, and UI', () => {
  afterEach(() => {
    cleanup();
    liveControlFleetRegistry.resetAccountState();
  });

  it('exposes chat-safe tools without raw coordinate clicking tools', () => {
    const chatTools = buildLiveControlToolSchemas({ mode: 'chat' }).map((t) => t.name);
    expect(chatTools).toContain(LIVE_CONTROL_TOOLS.GET_SESSION_HISTORY);
    expect(chatTools).toContain(LIVE_CONTROL_TOOLS.DISPATCH_TO_BRAIN);
    expect(chatTools).toContain(LIVE_CONTROL_TOOLS.QUERY_TASK_STATUS);
    expect(chatTools).toContain(LIVE_CONTROL_TOOLS.STOP_TASK);
    expect(chatTools).toContain(LIVE_CONTROL_TOOLS.LIST_MACHINES);
    expect(chatTools).not.toContain(LIVE_CONTROL_TOOLS.OPERATE_MACHINE);
    expect(chatTools).not.toContain(LIVE_CONTROL_TOOLS.OPERATE_FLEET);

    const desktopTools = buildLiveControlToolSchemas().map((t) => t.name);
    expect(desktopTools).toContain(LIVE_CONTROL_TOOLS.OPERATE_MACHINE);
    expect(desktopTools).not.toContain(LIVE_CONTROL_TOOLS.GET_SESSION_HISTORY);
  });

  it('sanitizes internal blocks, markers, base64, and includes prior voice summaries', () => {
    const cleaned = sanitizeChatTextForRealtime(
      'Hello <imcodes-agent-identity>secret</imcodes-agent-identity> data:image/png;base64,' + 'A'.repeat(64) + ' <!-- IMCODES_TASK DONE tsk_1 --> world',
    );
    expect(cleaned).toContain('Hello');
    expect(cleaned).toContain('world');
    expect(cleaned).not.toContain('secret');
    expect(cleaned).not.toContain('IMCODES_TASK');
    expect(cleaned).toContain('[inline-media]');

    const summaryPayload = buildVoiceCallSummaryPayload({
      callId: 'vc_prior',
      startedAt: 100,
      endedAt: 5000,
      turns: [{ role: 'user', text: 'Earlier voice check', ts: 200 }],
    })!;
    const events: TimelineEvent[] = [
      {
        eventId: 'e1',
        sessionId: 'deck_a_brain',
        ts: 10,
        seq: 1,
        epoch: 1,
        source: 'daemon',
        confidence: 'high',
        type: 'user.message',
        payload: { text: 'First question' },
      },
      {
        eventId: 'e2',
        sessionId: 'deck_a_brain',
        ts: 20,
        seq: 2,
        epoch: 1,
        source: 'daemon',
        confidence: 'high',
        type: LIVE_CONTROL_VOICE_SUMMARY_TIMELINE_EVENT,
        payload: summaryPayload as unknown as Record<string, unknown>,
      },
    ];
    const seed = buildChatHistorySeedSummary(events, 'Alpha');
    expect(seed).toContain('First question');
    expect(seed).toContain('PriorVoice:');
    expect(seed).toContain('Voice Call Summary');

    const ctx = buildVoiceDiscussionContext([
      { id: '1', role: 'user', text: 'Same idea', final: true, timestamp: 1 },
      { id: '2', role: 'user', text: 'Same idea', final: true, timestamp: 2 },
      { id: '3', role: 'assistant', text: 'Let us patch the test first', final: true, timestamp: 3 },
    ], 'Run the fix');
    expect(ctx.match(/Same idea/g)?.length).toBe(1);
    expect(ctx).toContain('patch the test first');
  });

  it('pins chat session for default dispatch, auto-watches running turns, and deduplicates hangup summary', () => {
    const sendMessage = vi.fn(() => true);
    const sendVoiceSummary = vi.fn(() => true);
    const injectSpokenEvent = vi.fn(async () => true);

    const bridge = new LiveControlBrainBridge();
    bridge.registerHost({
      getCurrentScope: () => ({
        accountScope: 'acct1',
        serverId: 'srv1',
        externalRelayOrigin: null,
        accountUserId: 'u1',
      }),
      getSessions: () => [
        { name: 'deck_a_brain', project: 'a', state: 'idle', label: 'Alpha' },
        { name: 'deck_b_brain', project: 'b', state: 'idle', label: 'Beta' },
      ],
      getActiveSessionName: () => 'deck_b_brain',
      sendMessage,
      stopSession: () => true,
      sendVoiceSummary,
      isReadOnlyShare: () => false,
    });
    bridge.bindLiveSession({
      sessionEpoch: 1,
      isProviderReady: () => true,
      isSpeaking: () => false,
      isPlaybackActive: () => false,
      injectSpokenEvent,
    });

    bridge.pinChatSession('deck_a_brain', 'Alpha');
    liveControlFleetRegistry.patchState({
      transcript: [
        { id: 't1', role: 'user', text: 'Let us update the API', final: true, timestamp: 10 },
        { id: 't2', role: 'assistant', text: 'Sure, send it to Alpha', final: true, timestamp: 20 },
      ],
    });

    const dispatched = bridge.dispatchToBrain({ instruction: 'Update the API handler' });
    expect(dispatched.ok).toBe(true);
    expect(dispatched.sessionName).toBe('deck_a_brain');
    expect(sendMessage).toHaveBeenCalledTimes(1);
    const sentText = (sendMessage.mock.calls[0] as unknown as [string, string])[1];
    expect(sentText).toContain('Update the API handler');
    expect(sentText).toContain('[Voice call context]');

    // 0-turn call sends no summary.
    expect(bridge.sendVoiceSummaryOnHangup({
      callId: 'vc_zero',
      startedAt: 1,
      dispatchCount: 0,
      usedMediaModes: ['audio'],
      transcript: [],
    })).toBe(false);
    expect(sendVoiceSummary).not.toHaveBeenCalled();

    // Valid call sends once and deduplicates repeat callId.
    const meta = {
      callId: 'vc_ok_1',
      startedAt: 1000,
      endedAt: 6000,
      dispatchCount: 1,
      usedMediaModes: ['audio', 'camera'] as const,
      transcript: liveControlFleetRegistry.getState().transcript,
    };
    expect(bridge.sendVoiceSummaryOnHangup(meta)).toBe(true);
    expect(bridge.sendVoiceSummaryOnHangup(meta)).toBe(false);
    expect(sendVoiceSummary).toHaveBeenCalledTimes(1);
  });

  it('switches MiniCPM-o audio -> omni via rolling mode_switch preserving initial context summary', async () => {
    const sentInitPayloads: Array<Record<string, unknown>> = [];
    class FakeSocket {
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
          sentInitPayloads.push(msg.payload);
          queueMicrotask(() => {
            for (const fn of this.listeners.get('message') ?? []) {
              fn({ data: JSON.stringify({ type: 'session.created' }) });
            }
          });
        }
      }
      resetUpstream() {
        return true;
      }
      close() {
        this.readyState = 3;
      }
      open() {
        for (const fn of this.listeners.get('open') ?? []) fn();
      }
    }

    const fakeWs = new FakeSocket();
    const provider = new MiniCpmOLiveControlProvider({
      createWebSocket: () => {
        queueMicrotask(() => fakeWs.open());
        return fakeWs as unknown as WebSocket;
      },
    });

    await provider.connect({
      config: {
        id: 'p1',
        name: 'MiniCPM',
        provider: 'minicpm-o',
        endpointUrl: 'ws://127.0.0.1:8080/v1/realtime',
        model: 'minicpm-o',
        voice: null,
        speed: null,
        hasApiKey: false,
        maskedApiKey: null,
        extraConfig: { rollingReleaseDelayMs: 0 },
      },
      visionSource: { id: 'noop', start: () => {}, stop: () => {}, subscribe: () => () => {} } as never,
      executor: { executeTool: async () => ({}), stopActions: async () => {} },
      tools: [],
      inputModeOverride: 'audio',
      systemPromptOverride: 'CHAT_PROMPT',
      initialContextSummary: 'SEED_HISTORY_TEXT',
      getContextSummary: () => 'ROLLING_LIVE_TRANSCRIPT',
    });

    expect(sentInitPayloads).toHaveLength(1);
    expect(sentInitPayloads[0]?.input_mode).toBe('audio');
    const seg0 = JSON.stringify(sentInitPayloads[0]?.system);
    expect(seg0).toContain('CHAT_PROMPT');
    expect(seg0).toContain('SEED_HISTORY_TEXT');

    provider.setInputMode('multimodal');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sentInitPayloads).toHaveLength(2);
    expect(sentInitPayloads[1]?.input_mode).toBe('omni');
    const seg1 = JSON.stringify(sentInitPayloads[1]?.system);
    expect(seg1).toContain('CHAT_PROMPT');
    expect(seg1).toContain('SEED_HISTORY_TEXT');
    expect(seg1).toContain('ROLLING_LIVE_TRANSCRIPT');
    expect(seg1).not.toContain('Remain silent');
    await provider.disconnect();
  });

  it('renders LiveVoiceSummaryCard collapsed by default and expands on click; hides trigger on readOnly', () => {
    const payload = buildVoiceCallSummaryPayload({
      callId: 'vc_ui_1',
      startedAt: 1000,
      endedAt: 62000,
      dispatchCount: 1,
      usedMediaModes: ['audio', 'camera'],
      turns: [
        { role: 'user', text: 'Look at this UI', ts: 2000 },
        { role: 'assistant', text: 'I see the button misaligned', ts: 3000 },
      ],
    })!;

    const { getByTestId, queryByText } = render(<LiveVoiceSummaryCard payload={payload} />);
    const card = getByTestId('live-voice-summary-card');
    expect(card.className).not.toContain('is-expanded');
    expect(queryByText('I see the button misaligned')).toBeNull();

    fireEvent.click(card.querySelector('button')!);
    expect(card.className).toContain('is-expanded');
    expect(queryByText('I see the button misaligned')).not.toBeNull();

    const ro = render(<LiveChatVoiceTrigger sessionId="deck_a_brain" readOnly />);
    expect(ro.queryByTestId('live-chat-voice-trigger')).toBeNull();
  });
});
