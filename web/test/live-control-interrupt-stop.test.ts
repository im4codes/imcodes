import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildLiveControlToolSchemas,
  type LiveControlExecutor,
  type LiveControlProvider,
  type LiveControlProviderConfig,
  type LiveControlProviderEvents,
  type LiveVisionSource,
} from '@shared/live-control.js';
import { MiniCpmOLiveControlProvider } from '../src/lib/live-control/providers/minicpm-o.js';
import { OpenAiRealtimeLiveControlProvider } from '../src/lib/live-control/providers/openai-realtime.js';
import { GeminiLiveControlProvider } from '../src/lib/live-control/providers/gemini-live.js';
import { registerLiveControlProvider } from '../src/lib/live-control/provider-registry.js';
import { liveControlFleetRegistry } from '../src/lib/live-control/fleet-registry.js';
import { LiveControlSessionHub } from '../src/lib/live-control/session-hub.js';

class FakeWebSocket {
  static OPEN = 1;
  readyState = 1;
  sent: Array<Record<string, unknown>> = [];
  closed = false;
  private listeners = new Map<string, Array<(ev: unknown) => void>>();

  constructor(
    public readonly url: string,
    public readonly protocols?: string | string[],
    autoOpen = true,
  ) {
    if (autoOpen) {
      queueMicrotask(() => this.emit('open', {}));
    }
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  emit(type: string, ev: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit('close', {});
  }
}

const dummyVision: LiveVisionSource = {
  id: 'dummy',
  listTargets: () => [],
  getCurrentViewMode: () => 'single',
  getFocusedTargetId: () => 'host_1',
  subscribeFrames: () => () => {},
  setViewMode: () => ({ ok: true }),
  captureFreshFrame: async () => null,
};

const dummyExecutor: LiveControlExecutor = {
  executeTool: async () => ({ ok: true }),
  stopActions: async () => {},
  preemptTarget: () => {},
};

function baseConfig(
  provider: LiveControlProviderConfig['provider'],
  endpointUrl: string,
  extraConfig?: Record<string, unknown>,
): LiveControlProviderConfig {
  return {
    id: `prof_${provider}`,
    name: provider,
    provider,
    endpointUrl,
    model: 'test-model',
    hasApiKey: false,
    extraConfig: { rollingReleaseDelayMs: 0, ...(extraConfig ?? {}) },
  };
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe('Live Control interrupt and emergencyStop safety', () => {
  afterEach(() => {
    vi.useRealTimers();
    liveControlFleetRegistry.resetAccountState();
  });

  it('MiniCPM-o clip05 counterexample: cuts old ws with session.close, drops unit 15/16 audio and tc_000003, and rolls silently with interrupt directive', async () => {
    vi.useFakeTimers();
    const sockets: FakeWebSocket[] = [];
    const onStateChange = vi.fn();
    const onAudioChunk = vi.fn();
    const onTranscript = vi.fn();
    const onToolCall = vi.fn();
    const onError = vi.fn();

    const provider = new MiniCpmOLiveControlProvider({
      createWebSocket: (url, protocols) => {
        const ws = new FakeWebSocket(url, protocols);
        sockets.push(ws);
        return ws as unknown as WebSocket;
      },
    });

    const connectPromise = provider.connect({
      config: baseConfig('minicpm-o', 'ws://127.0.0.1:8066/v1/realtime', {
        maxRollingRetries: 3,
        rollingBackoffMs: 100,
      }),
      visionSource: dummyVision,
      executor: dummyExecutor,
      tools: buildLiveControlToolSchemas(),
      getContextSummary: () => 'Viewing host_1',
      events: { onStateChange, onAudioChunk, onTranscript, onToolCall, onError },
    });

    await flushMicrotasks();
    const ws1 = sockets[0]!;
    expect(ws1.sent[0]?.type).toBe('session.init');
    ws1.emit('message', { data: JSON.stringify({ type: 'session.created' }) });
    await connectPromise;
    onStateChange.mockClear();

    // Model is streaming speech and an incomplete tool call tc_000003 (clip05 scenario).
    ws1.emit('message', {
      data: JSON.stringify({
        type: 'response.spoken.delta',
        delta: 'Checking screen now',
        audio_base64: 'QUJDRA==',
        sample_rate: 24000,
      }),
    });
    ws1.emit('message', {
      data: JSON.stringify({
        type: 'response.tool_call.begin',
        tool_call_id: 'tc_000003',
        name: 'inspect_screen',
      }),
    });
    ws1.emit('message', {
      data: JSON.stringify({
        type: 'response.tool_call.delta',
        tool_call_id: 'tc_000003',
        delta: '{"target":"host_1"',
      }),
    });
    expect(onAudioChunk).toHaveBeenCalledTimes(1);
    onAudioChunk.mockClear();
    onTranscript.mockClear();

    // User clicks 急停 / interrupt.
    await provider.interrupt();

    // Must send session.close (NOT unsupported response.interrupt) and close ws1 synchronously.
    expect(ws1.sent.some((m) => m.type === 'response.interrupt')).toBe(false);
    expect(ws1.sent[ws1.sent.length - 1]).toEqual({
      type: 'session.close',
      reason: 'user_interrupted',
    });
    expect(ws1.closed).toBe(true);
    // UI must NOT flash disconnected.
    expect(onStateChange.mock.calls.some(([s]) => s === 'disconnected')).toBe(false);

    // Roll opens ws2 immediately with context summary + interruption silence directive.
    await flushMicrotasks();
    expect(sockets.length).toBe(2);
    const ws2 = sockets[1]!;
    const initPayload = ws2.sent[0] as { type: string; payload: { system: { segments: Array<{ text: string }> } } };
    expect(initPayload.type).toBe('session.init');
    const segmentTexts = initPayload.payload.system.segments.map((s) => s.text).join('\n');
    expect(segmentTexts).toContain('Viewing host_1');
    expect(segmentTexts).toContain('interrupted/stopped');

    // Late unit_index=15/16 audio/text and tc_000003 completion arriving on ws1 MUST be dropped.
    ws1.emit('message', {
      data: JSON.stringify({
        type: 'response.spoken.delta',
        delta: ' as requested.',
        audio_base64: 'TEFURTE1',
        sample_rate: 24000,
      }),
    });
    ws1.emit('message', {
      data: JSON.stringify({
        type: 'response.spoken.delta.audio',
        audio_base64: 'TEFURTE2',
        sample_rate: 24000,
      }),
    });
    ws1.emit('message', {
      data: JSON.stringify({
        type: 'response.tool_call.done',
        tool_call_id: 'tc_000003',
        name: 'inspect_screen',
        arguments: { target: 'host_1' },
      }),
    });
    expect(onAudioChunk).not.toHaveBeenCalled();
    expect(onTranscript).not.toHaveBeenCalled();
    expect(onToolCall).not.toHaveBeenCalled();
    expect(ws1.sent.some((m) => m.type === 'input.tool_result')).toBe(false);
    expect(ws2.sent.some((m) => m.type === 'input.tool_result')).toBe(false);

    // Once ws2 finishes session.created, normal next-turn speech works cleanly.
    ws2.emit('message', { data: JSON.stringify({ type: 'session.created' }) });
    await flushMicrotasks();
    expect(onStateChange).toHaveBeenCalledWith('connected', 'rolling_reconnected');
    ws2.emit('message', {
      data: JSON.stringify({
        type: 'response.spoken.delta',
        delta: '新回合正常',
        audio_base64: 'TkVYVA==',
        sample_rate: 24000,
      }),
    });
    expect(onTranscript).toHaveBeenCalledWith('assistant', '新回合正常', false);
    expect(onAudioChunk).toHaveBeenCalledWith('TkVYVA==', 24000);

    await provider.disconnect();
  });

  it('MiniCPM-o coalesces rapid repeated interrupts, does not exhaust retries across user interrupts, and still exhausts on real failures', async () => {
    vi.useFakeTimers();
    const sockets: FakeWebSocket[] = [];
    const onStateChange = vi.fn();

    const provider = new MiniCpmOLiveControlProvider({
      createWebSocket: (url, protocols) => {
        const ws = new FakeWebSocket(url, protocols);
        sockets.push(ws);
        return ws as unknown as WebSocket;
      },
    });

    const connectPromise = provider.connect({
      config: baseConfig('minicpm-o', 'ws://127.0.0.1:8066/v1/realtime', {
        maxRollingRetries: 2,
        rollingBackoffMs: 100,
      }),
      visionSource: dummyVision,
      executor: dummyExecutor,
      tools: buildLiveControlToolSchemas(),
      events: { onStateChange },
    });
    await flushMicrotasks();
    sockets[0]!.emit('message', { data: JSON.stringify({ type: 'session.created' }) });
    await connectPromise;

    // 5 rapid interrupt clicks while ws2 has not received session.created yet -> only 1 new socket.
    for (let i = 0; i < 5; i += 1) {
      await provider.interrupt();
    }
    await flushMicrotasks();
    expect(sockets.length).toBe(2);

    // Complete 4 sequential user interrupts (> maxRollingRetries=2) without exhausting retries.
    for (let turn = 0; turn < 4; turn += 1) {
      const active = sockets[sockets.length - 1]!;
      active.emit('message', { data: JSON.stringify({ type: 'session.created' }) });
      await flushMicrotasks();
      await provider.interrupt();
      await flushMicrotasks();
    }
    expect(onStateChange.mock.calls.some(([, d]) => d === 'rolling_reconnect_exhausted')).toBe(false);

    // Next roll now fails continuously -> MUST still hit rolling_reconnect_exhausted with backoff.
    for (let retry = 0; retry < 4; retry += 1) {
      const failing = sockets[sockets.length - 1]!;
      if (!failing.closed) {
        failing.close();
      }
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(1000);
      await flushMicrotasks();
    }
    expect(onStateChange).toHaveBeenCalledWith('disconnected', 'rolling_reconnect_exhausted');
  });

  it('MiniCPM-o interrupt handles disconnected state and pre-session.created connect safely', async () => {
    vi.useFakeTimers();
    const sockets: FakeWebSocket[] = [];
    const provider = new MiniCpmOLiveControlProvider({
      createWebSocket: (url, protocols) => {
        const ws = new FakeWebSocket(url, protocols, false);
        sockets.push(ws);
        return ws as unknown as WebSocket;
      },
    });

    // Disconnected interrupt is a no-op and opens zero sockets.
    await provider.interrupt();
    expect(sockets.length).toBe(0);

    // Interrupt before open (initSent === false) attaches directive without duplicate sockets.
    const p1 = provider.connect({
      config: baseConfig('minicpm-o', 'ws://127.0.0.1:8066/v1/realtime'),
      visionSource: dummyVision,
      executor: dummyExecutor,
      tools: buildLiveControlToolSchemas(),
    });
    expect(sockets.length).toBe(1);
    await provider.interrupt();
    expect(sockets.length).toBe(1);
    sockets[0]!.emit('open', {});
    const segs1 = (sockets[0]!.sent[0] as { payload: { system: { segments: Array<{ text: string }> } } }).payload.system.segments;
    expect(segs1.some((s) => s.text.includes('interrupted/stopped'))).toBe(true);

    // Interrupt after session.init sent but before session.created rolls to ws2 and still resolves connect().
    await provider.interrupt();
    expect(sockets[0]!.closed).toBe(true);
    expect(sockets.length).toBe(2);
    sockets[1]!.emit('open', {});
    sockets[1]!.emit('message', { data: JSON.stringify({ type: 'session.created' }) });
    await expect(p1).resolves.toBeUndefined();
    expect(provider.isReady()).toBe(true);

    await provider.disconnect();
  });

  it('OpenAI Realtime suppresses late RTT audio, transcript, and tool frames after interrupt until next turn', async () => {
    let ws!: FakeWebSocket;
    const onAudioChunk = vi.fn();
    const onTranscript = vi.fn();
    const onToolCall = vi.fn();
    const provider = new OpenAiRealtimeLiveControlProvider({
      createWebSocket: (url, protocols) => {
        ws = new FakeWebSocket(url, protocols);
        return ws as unknown as WebSocket;
      },
    });

    const p = provider.connect({
      config: baseConfig('openai-realtime', 'wss://example.invalid/v1/realtime'),
      visionSource: dummyVision,
      executor: dummyExecutor,
      tools: buildLiveControlToolSchemas(),
      events: { onAudioChunk, onTranscript, onToolCall },
    });
    await flushMicrotasks();
    ws.emit('message', { data: JSON.stringify({ type: 'session.updated' }) });
    await p;

    ws.emit('message', { data: JSON.stringify({ type: 'response.created', response: { id: 'resp_1' } }) });
    ws.emit('message', { data: JSON.stringify({ type: 'response.output_audio.delta', response_id: 'resp_1', delta: 'QUJD' }) });
    expect(onAudioChunk).toHaveBeenCalledTimes(1);
    onAudioChunk.mockClear();

    await provider.interrupt();
    expect(ws.sent.some((m) => m.type === 'response.cancel')).toBe(true);

    // Late RTT chunks from resp_1 (or untagged) are dropped.
    ws.emit('message', { data: JSON.stringify({ type: 'response.output_audio.delta', response_id: 'resp_1', delta: 'TEFURQ==' }) });
    ws.emit('message', { data: JSON.stringify({ type: 'response.audio.delta', delta: 'TEFURTI=' }) });
    ws.emit('message', { data: JSON.stringify({ type: 'response.output_audio_transcript.delta', response_id: 'resp_1', delta: 'stale' }) });
    ws.emit('message', { data: JSON.stringify({ type: 'response.output_audio_transcript.done', response_id: 'resp_1', transcript: 'stale final' }) });
    ws.emit('message', {
      data: JSON.stringify({
        type: 'response.function_call_arguments.done',
        response_id: 'resp_1',
        call_id: 'fc_stale',
        name: 'inspect_screen',
        arguments: '{}',
      }),
    });
    expect(onAudioChunk).not.toHaveBeenCalled();
    expect(onTranscript).not.toHaveBeenCalled();
    expect(onToolCall).not.toHaveBeenCalled();

    // New response clears suppression; stale resp_1 frames stay suppressed until response.done.
    ws.emit('message', { data: JSON.stringify({ type: 'response.created', response: { id: 'resp_2' } }) });
    ws.emit('message', { data: JSON.stringify({ type: 'response.output_audio.delta', response_id: 'resp_1', delta: 'U1RBTEU=' }) });
    expect(onAudioChunk).not.toHaveBeenCalled();
    ws.emit('message', { data: JSON.stringify({ type: 'response.output_audio.delta', response_id: 'resp_2', delta: 'T0s=' }) });
    expect(onAudioChunk).toHaveBeenCalledWith('T0s=', 24000);
    ws.emit('message', { data: JSON.stringify({ type: 'response.done', response: { id: 'resp_1' } }) });

    await provider.disconnect();
  });

  it('Gemini Live suppresses late RTT modelTurn parts and tool calls after interrupt until interrupted/turnComplete or sendText', async () => {
    let ws!: FakeWebSocket;
    const onAudioChunk = vi.fn();
    const onTranscript = vi.fn();
    const onToolCall = vi.fn();
    const onStateChange = vi.fn();
    const provider = new GeminiLiveControlProvider({
      createWebSocket: (url) => {
        ws = new FakeWebSocket(url);
        return ws as unknown as WebSocket;
      },
    });

    const p = provider.connect({
      config: baseConfig('gemini-live', 'wss://example.invalid/ws'),
      visionSource: dummyVision,
      executor: dummyExecutor,
      tools: buildLiveControlToolSchemas(),
      events: { onAudioChunk, onTranscript, onToolCall, onStateChange },
    });
    await flushMicrotasks();
    ws.emit('message', { data: JSON.stringify({ setupComplete: {} }) });
    await p;

    await provider.interrupt();
    // Late modelTurn audio/text and functionCalls from the cancelled turn are dropped.
    ws.emit('message', {
      data: JSON.stringify({
        serverContent: {
          modelTurn: {
            parts: [
              { text: 'stale text' },
              { inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'TEFURQ==' } },
            ],
          },
        },
        toolCall: {
          functionCalls: [{ id: 'gl_stale', name: 'inspect_screen', args: {} }],
        },
      }),
    });
    await flushMicrotasks();
    expect(onAudioChunk).not.toHaveBeenCalled();
    expect(onTranscript).not.toHaveBeenCalled();
    expect(onToolCall).not.toHaveBeenCalled();

    // Server acknowledges interrupted -> next turn works normally.
    ws.emit('message', { data: JSON.stringify({ serverContent: { interrupted: true } }) });
    await flushMicrotasks();
    ws.emit('message', {
      data: JSON.stringify({
        serverContent: {
          modelTurn: {
            parts: [{ text: 'fresh reply' }],
          },
        },
        toolCall: {
          functionCalls: [{ id: 'gl_ok', name: 'list_machines', args: {} }],
        },
      }),
    });
    await flushMicrotasks();
    expect(onTranscript).toHaveBeenCalledWith('assistant', 'fresh reply', false);
    expect(onToolCall).toHaveBeenCalledWith(expect.objectContaining({ id: 'gl_ok', name: 'list_machines' }));

    // Interrupt followed by sendText also clears suppression cleanly.
    onTranscript.mockClear();
    await provider.interrupt();
    await provider.sendText('new prompt');
    ws.emit('message', {
      data: JSON.stringify({
        serverContent: { modelTurn: { parts: [{ text: 'after sendText' }] } },
      }),
    });
    await flushMicrotasks();
    expect(onTranscript).toHaveBeenCalledWith('assistant', 'after sendText', false);

    await provider.disconnect();
  });

  it.each(['emergencyStop', 'interruptSpeech'] as const)(
    'LiveControlSessionHub.%s cancels active actions and drops aborted in-flight tool replies for both success and error paths',
    async (action) => {
      const restoreProvider = () => registerLiveControlProvider('openai-realtime', () => new OpenAiRealtimeLiveControlProvider());
      let capturedEvents: LiveControlProviderEvents | undefined;
      const sendToolResult = vi.fn(async () => {});
      const interrupt = vi.fn(async () => {});
      const disconnect = vi.fn(async () => {});
      const fakeProvider: LiveControlProvider = {
        id: 'fake-openai',
        providerType: 'openai-realtime',
        connect: async (opts) => {
          capturedEvents = opts.events;
          opts.events?.onStateChange?.('connected');
        },
        sendAudioChunk: async () => {},
        sendVisionFrame: async () => {},
        sendToolResult,
        interrupt,
        disconnect,
      };

      registerLiveControlProvider('openai-realtime', () => fakeProvider);
      const hub = new LiveControlSessionHub();
      try {
        liveControlFleetRegistry.patchState({
          activeProfileId: 'prof_openai-realtime',
          profiles: [baseConfig('openai-realtime', 'wss://example.invalid/v1/realtime')],
        });
        await hub.connect('prof_openai-realtime');
        expect(capturedEvents?.onToolCall).toBeTypeOf('function');

        let resolveToolOk!: (v: { ok: boolean; data: string }) => void;
        let rejectToolErr!: (e: Error) => void;
        const toolSpy = vi.spyOn(hub.executor, 'executeTool')
          .mockImplementationOnce(() => new Promise((res) => { resolveToolOk = res; }))
          .mockImplementationOnce(() => new Promise((_, rej) => { rejectToolErr = rej; }));
        const stopActionsSpy = vi.spyOn(hub.executor, 'stopActions').mockResolvedValue(undefined);

        const replySpyOk = vi.fn(async () => {});
        capturedEvents!.onToolCall!({ id: 'tc_ok', name: 'inspect_screen', args: {}, reply: replySpyOk });
        capturedEvents!.onToolCall!({ id: 'tc_err', name: 'inspect_screen', args: {} });

        if (action === 'emergencyStop') {
          await hub.emergencyStop();
        } else {
          hub.interruptSpeech();
        }
        expect(interrupt).toHaveBeenCalledTimes(1);
        expect(stopActionsSpy).toHaveBeenCalledTimes(1);

        resolveToolOk({ ok: true, data: 'late' });
        rejectToolErr(new Error('aborted_by_stop'));
        await flushMicrotasks();

        expect(replySpyOk).not.toHaveBeenCalled();
        expect(sendToolResult).not.toHaveBeenCalled();

        // Post-stop/post-interrupt new tool call replies normally.
        toolSpy.mockResolvedValueOnce({ ok: true, message: 'after_stop' });
        capturedEvents!.onToolCall!({ id: 'tc_after', name: 'list_machines', args: {} });
        await flushMicrotasks();
        expect(sendToolResult).toHaveBeenCalledWith('tc_after', { ok: true, message: 'after_stop' });

        await hub.disconnect();
      } finally {
        restoreProvider();
      }
    },
  );

  it('OpenAI Realtime and Gemini Live direct-executor fallback drop aborted tool replies after interrupt()', async () => {
    // OpenAI Realtime direct executor path: must not clear suppression or send response.create.
    let oaiWs!: FakeWebSocket;
    let resolveOaiOk!: (v: { ok: boolean }) => void;
    let rejectOaiErr!: (e: Error) => void;
    const oaiExec: LiveControlExecutor = {
      executeTool: vi.fn()
        .mockImplementationOnce(() => new Promise((res) => { resolveOaiOk = res; }))
        .mockImplementationOnce(() => new Promise((_, rej) => { rejectOaiErr = rej; })),
      stopActions: async () => {},
      preemptTarget: () => {},
    };
    const oai = new OpenAiRealtimeLiveControlProvider({
      createWebSocket: (url, protocols) => {
        oaiWs = new FakeWebSocket(url, protocols);
        return oaiWs as unknown as WebSocket;
      },
    });
    const oaiAudio = vi.fn();
    const oaiConnect = oai.connect({
      config: baseConfig('openai-realtime', 'wss://example.invalid/v1/realtime'),
      visionSource: dummyVision,
      executor: oaiExec,
      tools: buildLiveControlToolSchemas(),
      events: { onAudioChunk: oaiAudio },
    });
    await flushMicrotasks();
    oaiWs.emit('message', { data: JSON.stringify({ type: 'session.updated' }) });
    await oaiConnect;
    oaiWs.emit('message', {
      data: JSON.stringify({ type: 'response.function_call_arguments.done', call_id: 'fc_1', name: 'inspect_screen', arguments: '{}' }),
    });
    oaiWs.emit('message', {
      data: JSON.stringify({ type: 'response.function_call_arguments.done', call_id: 'fc_2', name: 'inspect_screen', arguments: '{}' }),
    });
    await oai.interrupt();
    resolveOaiOk({ ok: true });
    rejectOaiErr(new Error('aborted'));
    await flushMicrotasks();
    expect(oaiWs.sent.some((m) => m.type === 'response.create')).toBe(false);
    expect(oaiWs.sent.some((m) => m.type === 'conversation.item.create')).toBe(false);
    // Suppression remains intact for late audio arriving after aborted tool settled.
    oaiWs.emit('message', { data: JSON.stringify({ type: 'response.output_audio.delta', delta: 'TEFURQ==' }) });
    expect(oaiAudio).not.toHaveBeenCalled();
    await oai.disconnect();

    // Gemini Live direct executor path: must not clear suppression or send toolResponse.
    let gemWs!: FakeWebSocket;
    let resolveGemOk!: (v: { ok: boolean }) => void;
    let rejectGemErr!: (e: Error) => void;
    const gemExec: LiveControlExecutor = {
      executeTool: vi.fn()
        .mockImplementationOnce(() => new Promise((res) => { resolveGemOk = res; }))
        .mockImplementationOnce(() => new Promise((_, rej) => { rejectGemErr = rej; })),
      stopActions: async () => {},
      preemptTarget: () => {},
    };
    const gem = new GeminiLiveControlProvider({
      createWebSocket: (url) => {
        gemWs = new FakeWebSocket(url);
        return gemWs as unknown as WebSocket;
      },
    });
    const gemAudio = vi.fn();
    const gemConnect = gem.connect({
      config: baseConfig('gemini-live', 'wss://example.invalid/ws'),
      visionSource: dummyVision,
      executor: gemExec,
      tools: buildLiveControlToolSchemas(),
      events: { onAudioChunk: gemAudio },
    });
    await flushMicrotasks();
    gemWs.emit('message', { data: JSON.stringify({ setupComplete: {} }) });
    await gemConnect;
    gemWs.emit('message', {
      data: JSON.stringify({
        toolCall: {
          functionCalls: [
            { id: 'gl_1', name: 'inspect_screen', args: {} },
            { id: 'gl_2', name: 'inspect_screen', args: {} },
          ],
        },
      }),
    });
    await flushMicrotasks();
    await gem.interrupt();
    resolveGemOk({ ok: true });
    rejectGemErr(new Error('aborted'));
    await flushMicrotasks();
    expect(gemWs.sent.some((m) => 'toolResponse' in m)).toBe(false);
    gemWs.emit('message', {
      data: JSON.stringify({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'TEFURQ==' } }] },
        },
      }),
    });
    await flushMicrotasks();
    expect(gemAudio).not.toHaveBeenCalled();
    await gem.disconnect();
  });

  it('MiniCPM-o handles all 3 native listen barge-in shapes without closing WS, cuts queued audio after turn_eos, ignores idle ticks, and uses bilingual prompt', async () => {
    vi.useFakeTimers();
    const sockets: FakeWebSocket[] = [];
    const onStateChange = vi.fn();
    const onTranscript = vi.fn();
    const onAudioChunk = vi.fn();

    const provider = new MiniCpmOLiveControlProvider({
      createWebSocket: (url, protocols) => {
        const ws = new FakeWebSocket(url, protocols);
        sockets.push(ws);
        return ws as unknown as WebSocket;
      },
    });

    const connectPromise = provider.connect({
      config: baseConfig('minicpm-o', 'ws://127.0.0.1:8066/v1/realtime'),
      visionSource: dummyVision,
      executor: dummyExecutor,
      tools: buildLiveControlToolSchemas(),
      events: { onStateChange, onTranscript, onAudioChunk },
    });
    await flushMicrotasks();
    const ws = sockets[0]!;

    // Verify DEFAULT_SYSTEM_PROMPT instructs same-language concise replies and omitting raw IDs.
    const initMsg = ws.sent[0] as { payload: { system: { segments: Array<{ text: string }> } } };
    const sysPrompt = initMsg.payload.system.segments.map((s) => s.text).join(' ');
    expect(sysPrompt).toContain('same language the user speaks');
    expect(sysPrompt).toContain('Chinese for Chinese');
    expect(sysPrompt).toContain('English for English');
    expect(sysPrompt).toContain('never read raw internal IDs');
    expect(sysPrompt).toContain('watch or narrate live screen or video changes');
    expect(sysPrompt).toContain('without clicking or switching windows unless asked to operate');

    ws.emit('message', { data: JSON.stringify({ type: 'session.created' }) });
    await connectPromise;
    onStateChange.mockClear();

    // 1. response.listen during active speech flushes text, emits interrupted, keeps WS open.
    ws.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta', delta: '正在打开', audio_base64: 'QUJD', sample_rate: 24000 }) });
    ws.emit('message', { data: JSON.stringify({ type: 'response.listen' }) });
    expect(onStateChange).toHaveBeenCalledWith('connected', 'interrupted');
    expect(onTranscript).toHaveBeenCalledWith('assistant', '', true);
    expect(ws.closed).toBe(false);
    expect(sockets.length).toBe(1);

    // Idle repeat listen tick must be a silent no-op.
    onStateChange.mockClear();
    onTranscript.mockClear();
    ws.emit('message', { data: JSON.stringify({ type: 'response.listen' }) });
    ws.emit('message', { data: JSON.stringify({ type: 'response.output.delta', kind: 'listen' }) });
    ws.emit('message', { data: JSON.stringify({ type: 'response.spoken.end', reason: 'listen', full_text: '' }) });
    expect(onStateChange).not.toHaveBeenCalled();
    expect(onTranscript).not.toHaveBeenCalled();

    // 2. response.output.delta { kind: 'listen' } during active speech cuts playback and keeps WS open.
    ws.emit('message', { data: JSON.stringify({ type: 'response.output.delta', kind: 'text', delta: '好的，' }) });
    ws.emit('message', { data: JSON.stringify({ type: 'response.output.delta', kind: 'listen' }) });
    expect(onStateChange).toHaveBeenCalledWith('connected', 'interrupted');
    expect(ws.closed).toBe(false);
    expect(sockets.length).toBe(1);

    // 3. response.spoken.end { reason: 'turn_eos' } followed by { reason: 'listen' } still cuts queued audio!
    onStateChange.mockClear();
    onTranscript.mockClear();
    ws.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta.audio', audio_base64: 'QVVESU8=', sample_rate: 24000 }) });
    ws.emit('message', { data: JSON.stringify({ type: 'response.spoken.end', reason: 'turn_eos', full_text: '已完成' }) });
    expect(onStateChange).not.toHaveBeenCalled();
    ws.emit('message', { data: JSON.stringify({ type: 'response.spoken.end', reason: 'listen', full_text: '' }) });
    expect(onStateChange).toHaveBeenCalledWith('connected', 'interrupted');
    // Must not duplicate an empty final transcript after turn_eos already finalized text.
    expect(onTranscript.mock.calls.filter(([r, t, f]) => r === 'assistant' && t === '' && f === true)).toHaveLength(0);
    expect(ws.closed).toBe(false);
    expect(sockets.length).toBe(1);

    // Subsequent idle listen stays quiet.
    onStateChange.mockClear();
    ws.emit('message', { data: JSON.stringify({ type: 'response.spoken.end', reason: 'listen', full_text: '' }) });
    expect(onStateChange).not.toHaveBeenCalled();

    await provider.disconnect();
  });

  it('MiniCPM-o drops stale post-listen unit_index frames (act02_trace counterexample) and resets cutoff on new WS leg', async () => {
    vi.useFakeTimers();
    const sockets: FakeWebSocket[] = [];
    const onStateChange = vi.fn();
    const onTranscript = vi.fn();
    const onAudioChunk = vi.fn();
    const provider = new MiniCpmOLiveControlProvider({
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    const connectPromise = provider.connect({
      config: {
        providerType: 'minicpm-o',
        endpointUrl: 'ws://127.0.0.1:8080/v1/realtime',
        extraConfig: { rollKvThreshold: 100, rollingBackoffMs: 10, rollingReleaseDelayMs: 0 },
      },
      visionSource: { captureFrame: vi.fn().mockResolvedValue(null) },
      executor: { executeTool: vi.fn() },
      tools: [],
      events: { onStateChange, onTranscript, onAudioChunk },
    });

    const ws1 = sockets[0]!;
    ws1.emit('open', {});
    ws1.emit('message', { data: JSON.stringify({ type: 'session.created' }) });
    await connectPromise;
    onStateChange.mockClear();
    onTranscript.mockClear();
    onAudioChunk.mockClear();

    // Replicate act02_trace.json: unit 15 plays, unit 19 triggers native listen barge-in.
    ws1.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta', unit_index: 15, delta: '好的我看看', audio_base64: 'VDE1', sample_rate: 24000 }) });
    expect(onAudioChunk).toHaveBeenCalledTimes(1);
    expect(onTranscript).toHaveBeenCalledWith('assistant', '好的我看看', false);

    ws1.emit('message', { data: JSON.stringify({ type: 'response.spoken.end', unit_index: 19, reason: 'listen', full_text: '' }) });
    expect(onStateChange).toHaveBeenCalledWith('connected', 'interrupted');

    onStateChange.mockClear();
    onTranscript.mockClear();
    onAudioChunk.mockClear();

    // Delayed unit 17 (17 <= 19) and equal unit 19 (19 <= 19) across all spoken/output/end/done shapes MUST drop.
    ws1.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta', unit_index: 17, delta: '迟到字幕', audio_base64: 'TEFURTE3', sample_rate: 24000 }) });
    ws1.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta.audio', unit_index: 17, audio_base64: 'TEFURTE3QQ==', sample_rate: 24000 }) });
    ws1.emit('message', { data: JSON.stringify({ type: 'response.output.delta', unit_index: 17, kind: 'text', delta: '迟到文本' }) });
    ws1.emit('message', { data: JSON.stringify({ type: 'response.output.delta', unit_index: 17, kind: 'audio', audio_base64: 'TEFURU9VVA==', sample_rate: 24000 }) });
    ws1.emit('message', { data: JSON.stringify({ type: 'response.spoken.end', unit_index: 17, reason: 'turn_eos', full_text: '迟到结尾' }) });
    ws1.emit('message', { data: JSON.stringify({ type: 'response.spoken.done', unit_index: 17, text: '迟到完成' }) });
    ws1.emit('message', { data: JSON.stringify({ type: 'response.done', unit_index: 17, text: '迟到done' }) });
    ws1.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta', unit_index: 19, delta: '同unit迟到', audio_base64: 'TEFURTE5', sample_rate: 24000 }) });
    ws1.emit('message', { data: JSON.stringify({ type: 'response.unit.committed', unit_index: 17, text: '迟到提交' }) });

    expect(onAudioChunk).not.toHaveBeenCalled();
    expect(onTranscript).not.toHaveBeenCalled();
    expect(onStateChange).not.toHaveBeenCalled();

    // Legitimate newer turn (unit_index 24 > 19) plays normally; stale end (unit 17) must NOT interrupt it.
    ws1.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta', unit_index: 24, delta: '新回合', audio_base64: 'TkVXMJQ=', sample_rate: 24000 }) });
    ws1.emit('message', { data: JSON.stringify({ type: 'response.spoken.end', unit_index: 17, reason: 'turn_eos', full_text: '旧结尾' }) });
    expect(onAudioChunk).toHaveBeenCalledTimes(1);
    expect(onAudioChunk).toHaveBeenCalledWith('TkVXMJQ=', 24000);
    expect(onTranscript).toHaveBeenCalledWith('assistant', '新回合', false);
    expect(onTranscript).not.toHaveBeenCalledWith('assistant', '旧结尾', true);

    // Version skew: frames without unit_index or invalid non-integer unit_index are NOT dropped.
    onAudioChunk.mockClear();
    onTranscript.mockClear();
    ws1.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta', delta: '无序号', audio_base64: 'Tk9JRA==', sample_rate: 24000 }) });
    ws1.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta', unit_index: 1.5, delta: '小数', audio_base64: 'RkxPQVQ=', sample_rate: 24000 }) });
    ws1.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta', unit_index: '17', delta: '字符串', audio_base64: 'U1RS', sample_rate: 24000 }) });
    expect(onAudioChunk).toHaveBeenCalledTimes(3);

    // Idle (!wasActive) listen frames across response.listen and response.output.delta(kind='listen')
    // still advance the cutoff monotonically; an older unit_index never moves it backward.
    ws1.emit('message', { data: JSON.stringify({ type: 'response.spoken.end', unit_index: 24, reason: 'turn_eos', full_text: '新回合' }) });
    ws1.emit('message', { data: JSON.stringify({ type: 'response.listen', unit_index: 30 }) });
    ws1.emit('message', { data: JSON.stringify({ type: 'response.output.delta', kind: 'listen', unit_index: 28 }) });
    ws1.emit('message', { data: JSON.stringify({ type: 'response.output.delta', kind: 'listen', unit_index: 32 }) });
    onAudioChunk.mockClear();
    onTranscript.mockClear();
    ws1.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta', unit_index: 29, delta: '旧29', audio_base64: 'TDI5', sample_rate: 24000 }) });
    ws1.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta', unit_index: 32, delta: '同32', audio_base64: 'TDMy', sample_rate: 24000 }) });
    expect(onAudioChunk).not.toHaveBeenCalled();
    expect(onTranscript).not.toHaveBeenCalled();

    // Rolling reconnect (new WS leg) resets listenCutoffUnitIndex to -1 so unit_index=0 plays normally.
    // response.unit.metrics with kv_cache_length >= rollKvThreshold (100) triggers rolling reconnect.
    ws1.emit('message', { data: JSON.stringify({ type: 'response.unit.metrics', metrics: { kv_cache_length: 150 } }) });
    await vi.advanceTimersByTimeAsync(100);
    expect(sockets.length).toBe(2);
    const ws2 = sockets[1]!;
    ws2.emit('open', {});
    ws2.emit('message', { data: JSON.stringify({ type: 'session.created' }) });
    await flushMicrotasks();

    onAudioChunk.mockClear();
    onTranscript.mockClear();
    ws2.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta', unit_index: 0, delta: '新连接首帧', audio_base64: 'TEVHMlUw', sample_rate: 24000 }) });
    ws2.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta', unit_index: 1, delta: '第二帧', audio_base64: 'TEVHMlUx', sample_rate: 24000 }) });
    expect(onAudioChunk).toHaveBeenCalledTimes(2);
    expect(onAudioChunk).toHaveBeenNthCalledWith(1, 'TEVHMlUw', 24000);
    expect(onTranscript).toHaveBeenCalledWith('assistant', '新连接首帧', false);

    // Disconnect also resets cutoff so a subsequent fresh connect() starts cleanly from unit_index=0.
    ws2.emit('message', { data: JSON.stringify({ type: 'response.listen', unit_index: 10 }) });
    await provider.disconnect();
    const connect2 = provider.connect({
      config: {
        providerType: 'minicpm-o',
        endpointUrl: 'ws://127.0.0.1:8080/v1/realtime',
      },
      visionSource: { captureFrame: vi.fn().mockResolvedValue(null) },
      executor: { executeTool: vi.fn() },
      tools: [],
      events: { onStateChange, onTranscript, onAudioChunk },
    });
    const ws3 = sockets[2]!;
    ws3.emit('open', {});
    ws3.emit('message', { data: JSON.stringify({ type: 'session.created' }) });
    await connect2;
    onAudioChunk.mockClear();
    ws3.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta', unit_index: 0, delta: '重连首帧', audio_base64: 'V0szVTA=', sample_rate: 24000 }) });
    expect(onAudioChunk).toHaveBeenCalledWith('V0szVTA=', 24000);

    await provider.disconnect();
  });
});
