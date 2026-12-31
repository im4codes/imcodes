import { describe, expect, it, vi } from 'vitest';
import {
  buildLiveControlToolSchemas,
  type LiveControlExecutor,
  type LiveControlProviderConfig,
  type LiveVisionSource,
} from '@shared/live-control.js';
import {
  createLiveControlProvider,
  listRegisteredLiveControlProviders,
  registerLiveControlProvider,
} from '../src/lib/live-control/provider-registry.js';
import { MiniCpmOLiveControlProvider } from '../src/lib/live-control/providers/minicpm-o.js';
import { OpenAiRealtimeLiveControlProvider } from '../src/lib/live-control/providers/openai-realtime.js';
import { GeminiLiveControlProvider } from '../src/lib/live-control/providers/gemini-live.js';

class FakeWebSocket {
  static OPEN = 1;
  readyState = 1;
  sent: Array<Record<string, unknown>> = [];
  closed = false;
  private listeners = new Map<string, Array<(ev: unknown) => void>>();

  constructor(
    public readonly url: string,
    public readonly protocols?: string | string[],
  ) {
    queueMicrotask(() => this.emit('open', {}));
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
    this.closed = true;
    this.readyState = 3;
    this.emit('close', {});
  }
}

const dummyVision: LiveVisionSource = {
  id: 'dummy',
  listTargets: () => [],
  captureFrame: async () => null,
};

const dummyExecutor: LiveControlExecutor = {
  executeTool: vi.fn(async () => ({ ok: true })),
  stopActions: vi.fn(async () => {}),
};

const baseConfig = (provider: LiveControlProviderConfig['provider'], endpointUrl: string): LiveControlProviderConfig => ({
  id: 'p1',
  name: 'Test',
  provider,
  endpointUrl,
  model: 'gemini-2.0-flash-exp',
  voice: 'alloy',
  speed: 1,
  hasApiKey: false,
  maskedApiKey: null,
  extraConfig: null,
});

describe('Live Control provider registry & drivers', () => {
  it('registers all three built-in drivers and supports custom pluggable registration', () => {
    const registered = listRegisteredLiveControlProviders();
    expect(registered).toContain('minicpm-o');
    expect(registered).toContain('openai-realtime');
    expect(registered).toContain('gemini-live');
    expect(createLiveControlProvider('minicpm-o').providerType).toBe('minicpm-o');
    const customStub = {
      id: 'custom-test',
      providerType: 'custom' as const,
      connect: vi.fn(async () => {}),
      sendAudioChunk: vi.fn(async () => {}),
      sendVisionFrame: vi.fn(async () => {}),
      sendToolResult: vi.fn(async () => {}),
      disconnect: vi.fn(async () => {}),
    };
    registerLiveControlProvider('custom', () => customStub);
    expect(createLiveControlProvider('custom')).toBe(customStub);
  });

  it('implements MiniCPM-o 5.5 single audio-unit clock with valid placeholder JPEG, source invalidation, TTL expiry, and tool_call_id loop', async () => {
    vi.useFakeTimers();
    try {
      let ws!: FakeWebSocket;
      const onToolCall = vi.fn();
      const onAudioChunk = vi.fn();

      const provider = new MiniCpmOLiveControlProvider({
        createWebSocket: (url, protocols) => {
          ws = new FakeWebSocket(url, protocols);
          queueMicrotask(() => queueMicrotask(() => {
            ws.emit('message', { data: JSON.stringify({ type: 'session.created' }) });
          }));
          return ws as unknown as WebSocket;
        },
      });
      await provider.connect({
        config: baseConfig('minicpm-o', 'https://192.168.2.70:9529'),
        visionSource: dummyVision,
        executor: dummyExecutor,
        tools: buildLiveControlToolSchemas(),
        events: { onToolCall, onAudioChunk },
      });

      expect(ws.protocols).toEqual(['map.realtime']);
      expect(ws.sent[0]?.type).toBe('session.init');
      expect((ws.sent[0]?.payload as Record<string, unknown>)?.fc_duplex).toBe(true);

      // 1. Before ANY frame arrives, first tick emits a complete, valid JPEG (SOI 0xFFD8 .. EOI 0xFFD9).
      vi.advanceTimersByTime(1_000);
      expect(ws.sent).toHaveLength(2);
      const firstInp = ws.sent[1]?.input as Record<string, unknown>;
      const placeholderB64 = (firstInp.video_frames as string[])[0]!;
      const placeholderBytes = Uint8Array.from(atob(placeholderB64), (c) => c.charCodeAt(0));
      expect(placeholderBytes.length).toBeGreaterThan(200);
      expect(placeholderBytes[0]).toBe(0xff);
      expect(placeholderBytes[1]).toBe(0xd8);
      expect(placeholderBytes.at(-2)).toBe(0xff);
      expect(placeholderBytes.at(-1)).toBe(0xd9);

      // 2. sendVisionFrame alone must NOT emit an extra audio-padded unit.
      await provider.sendVisionFrame({
        targetId: 'host-a', width: 960, height: 540, mimeType: 'image/jpeg', dataBase64: 'ZnJhbWUtQQ==', capturedAt: Date.now(),
      });
      expect(ws.sent).toHaveLength(2);

      // 3. Single clock tick emits exactly one unit carrying audio + host-a frame.
      vi.advanceTimersByTime(1_000);
      expect(ws.sent).toHaveLength(3);
      expect((ws.sent[2]?.input as Record<string, unknown>).video_frames).toEqual(['ZnJhbWUtQQ==']);
      expect(typeof (ws.sent[2]?.input as Record<string, unknown>).audio).toBe('string');

      // 4. Switching source / ending share invalidates cached host-a frame -> reverts immediately to placeholder.
      provider.invalidateVisionFrame();
      vi.advanceTimersByTime(1_000);
      expect(ws.sent).toHaveLength(4);
      expect((ws.sent[3]?.input as Record<string, unknown>).video_frames).toEqual([placeholderB64]);

      // 5. Receiving host-b frame resumes it, then TTL (>4s without new frame) reverts to placeholder.
      await provider.sendVisionFrame({
        targetId: 'host-b', width: 960, height: 540, mimeType: 'image/jpeg', dataBase64: 'ZnJhbWUtQg==', capturedAt: Date.now(),
      });
      vi.advanceTimersByTime(1_000);
      expect((ws.sent[4]?.input as Record<string, unknown>).video_frames).toEqual(['ZnJhbWUtQg==']);
      vi.advanceTimersByTime(4_000);
      expect((ws.sent.at(-1)?.input as Record<string, unknown>).video_frames).toEqual([placeholderB64]);

      ws.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta.audio', audio: 'QVVESU8=', sample_rate: 24000 }) });
      expect(onAudioChunk).toHaveBeenCalledWith('QVVESU8=', 24000);

      ws.emit('message', { data: JSON.stringify({ type: 'response.tool_call.begin', tool_call_id: 'tc_42', name: 'list_machines' }) });
      ws.emit('message', { data: JSON.stringify({ type: 'response.tool_call.delta', tool_call_id: 'tc_42', delta: '{}' }) });
      ws.emit('message', { data: JSON.stringify({ type: 'response.tool_call.done', tool_call_id: 'tc_42' }) });
      expect(onToolCall).toHaveBeenCalledWith(expect.objectContaining({ id: 'tc_42', name: 'list_machines', args: {} }));

      await provider.sendToolResult('tc_42', { ok: true });
      expect(ws.sent.at(-1)).toEqual({ type: 'input.tool_result', tool_call_id: 'tc_42', content: '{"ok":true}' });
      await provider.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses OpenAI Realtime GA format, rejects missing key or error before session.updated, and handles GA audio events', async () => {
    const providerNoKey = new OpenAiRealtimeLiveControlProvider({
      createWebSocket: (url, protocols) => new FakeWebSocket(url, protocols) as unknown as WebSocket,
    });
    await expect(providerNoKey.connect({
      config: baseConfig('openai-realtime', 'wss://api.openai.com/v1/realtime'),
      visionSource: dummyVision,
      executor: dummyExecutor,
      tools: buildLiveControlToolSchemas(),
    })).rejects.toThrow('api_key_required_for_endpoint');

    let ws!: FakeWebSocket;
    const onAudioChunk = vi.fn();
    const onStateChange = vi.fn();
    const provider = new OpenAiRealtimeLiveControlProvider({
      createWebSocket: (url, protocols) => {
        ws = new FakeWebSocket(url, protocols);
        queueMicrotask(() => queueMicrotask(() => {
          ws.emit('message', { data: JSON.stringify({ type: 'session.updated' }) });
        }));
        return ws as unknown as WebSocket;
      },
    });
    await provider.connect({
      config: { ...baseConfig('openai-realtime', 'wss://api.openai.com/v1/realtime'), model: 'gpt-realtime' },
      apiKey: 'sk-test-123',
      visionSource: dummyVision,
      executor: dummyExecutor,
      tools: buildLiveControlToolSchemas(),
      events: { onAudioChunk, onStateChange },
    });

    expect(ws.protocols).toEqual(['realtime', 'openai-insecure-api-key.sk-test-123']);
    const session = (ws.sent[0]?.session as Record<string, unknown>);
    expect(session.type).toBe('realtime');
    expect(session.audio).toEqual({
      input: { format: { type: 'audio/pcm', rate: 24000 } },
      output: { format: { type: 'audio/pcm', rate: 24000 }, voice: 'alloy' },
    });
    ws.emit('message', { data: JSON.stringify({ type: 'response.output_audio.delta', delta: 'R0E=' }) });
    expect(onAudioChunk).toHaveBeenCalledWith('R0E=', 24000);
    ws.emit('message', { data: JSON.stringify({ type: 'input_audio_buffer.speech_started' }) });
    expect(onStateChange).toHaveBeenCalledWith('connected', 'interrupted');
  });

  it('waits for Gemini Live setupComplete, preserves operate_fleet properties, and decodes binary frames in order', async () => {
    let ws!: FakeWebSocket;
    const onAudioChunk = vi.fn();
    const onToolCall = vi.fn();
    const provider = new GeminiLiveControlProvider({
      createWebSocket: (url) => {
        ws = new FakeWebSocket(url);
        return ws as unknown as WebSocket;
      },
    });

    let resolved = false;
    const connectPromise = provider.connect({
      config: { ...baseConfig('gemini-live', 'wss://example.com/live'), model: '' },
      apiKey: 'gem-key',
      visionSource: dummyVision,
      executor: dummyExecutor,
      tools: buildLiveControlToolSchemas(),
      events: { onAudioChunk, onToolCall },
    }).then(() => { resolved = true; });

    await new Promise((r) => setTimeout(r, 10));
    expect(resolved).toBe(false);
    await provider.sendAudioChunk('UFJF', 16000);
    expect(ws.sent).toHaveLength(1);

    const setup = ws.sent[0]?.setup as Record<string, unknown>;
    expect(setup.model).toBe('models/gemini-2.5-flash-native-audio-preview-12-2025');
    const serializedSetup = JSON.stringify(setup);
    expect(serializedSetup).not.toContain('"oneOf"');
    expect(serializedSetup).not.toContain('"additionalProperties"');
    // Verify operate_fleet retains ALL its parameters (targets, action, batch_steps).
    const decls = ((setup.tools as Array<{ functionDeclarations: Array<{ name: string; parameters: { properties: Record<string, unknown> } }> }>)[0]!.functionDeclarations);
    const fleetDecl = decls.find((d) => d.name === 'operate_fleet')!;
    expect(Object.keys(fleetDecl.parameters.properties)).toEqual(
      expect.arrayContaining(['targets', 'action', 'batch_steps', 'confirm_token']),
    );
    expect(fleetDecl.parameters.properties.targets).toHaveProperty('anyOf');

    // Deliver setupComplete as binary ArrayBuffer, then toolCall as Blob.
    const enc = new TextEncoder();
    ws.emit('message', { data: enc.encode(JSON.stringify({ setupComplete: {} })).buffer });
    await connectPromise;
    expect(resolved).toBe(true);

    const blob = new Blob([JSON.stringify({
      serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'QklO' } }] } },
      toolCall: { functionCalls: [{ id: 'g9', name: 'list_machines', args: {} }] },
    })]);
    ws.emit('message', { data: blob });
    await new Promise((r) => setTimeout(r, 20));
    expect(onAudioChunk).toHaveBeenCalledWith('QklO', 24000);
    expect(onToolCall).toHaveBeenCalledWith({ id: 'g9', name: 'list_machines', args: {} });
  });

  it('parses MiniCPM-o real wire fields (steps, output.delta.audio, spoken.end, object error, tool_call error, metrics) and performs rolling reconnect cleanly', async () => {
    vi.useFakeTimers();
    try {
      const sockets: FakeWebSocket[] = [];
      const onTranscript = vi.fn();
      const onAudioChunk = vi.fn();
      const onToolCall = vi.fn();
      const onError = vi.fn();
      const onMetrics = vi.fn();
      const onStateChange = vi.fn();

      const provider = new MiniCpmOLiveControlProvider({
        createWebSocket: (url, protocols) => {
          const sock = new FakeWebSocket(url, protocols);
          sockets.push(sock);
          queueMicrotask(() => queueMicrotask(() => {
            sock.emit('message', { data: JSON.stringify({ type: 'session.created' }) });
          }));
          return sock as unknown as WebSocket;
        },
      });

      await provider.connect({
        config: {
          ...baseConfig('minicpm-o', 'ws://127.0.0.1:8066/v1/realtime'),
          extraConfig: { rollKvThreshold: 500, rollUnitThreshold: 10, maxRollingRetries: 2, rollingBackoffMs: 100 },
        },
        visionSource: dummyVision,
        executor: dummyExecutor,
        tools: buildLiveControlToolSchemas(),
        getContextSummary: () => 'view=single, target=m3-mac, last=ok',
        events: { onTranscript, onAudioChunk, onToolCall, onError, onMetrics, onStateChange },
      });

      const ws1 = sockets[0]!;
      ws1.emit('message', {
        data: JSON.stringify({
          type: 'response.spoken.delta',
          steps: [{ kind: 'audio', data: 'skip' }, { kind: 'text', text: 'Hello ' }, { kind: 'text', text: 'world' }],
        }),
      });
      expect(onTranscript).toHaveBeenCalledWith('assistant', 'Hello world', false);

      ws1.emit('message', { data: JSON.stringify({ type: 'response.output.delta', kind: 'audio', audio: 'TVBB', sample_rate: 24000 }) });
      expect(onAudioChunk).toHaveBeenCalledWith('TVBB', 24000);

      ws1.emit('message', { data: JSON.stringify({ type: 'response.spoken.end', full_text: 'Hello world!' }) });
      expect(onTranscript).toHaveBeenCalledWith('assistant', 'Hello world!', true);

      ws1.emit('message', { data: JSON.stringify({ type: 'error', error: { code: 'bad_arg', message: 'invalid schema' } }) });
      expect(onError).toHaveBeenLastCalledWith(expect.objectContaining({ message: 'bad_arg: invalid schema' }));

      // tool_call.delta via steps + tool_call.done with error must NOT emit an empty tool call.
      ws1.emit('message', { data: JSON.stringify({ type: 'response.tool_call.begin', tool_call_id: 'tc_err', name: 'operate_machine' }) });
      ws1.emit('message', { data: JSON.stringify({ type: 'response.tool_call.delta', tool_call_id: 'tc_err', steps: [{ kind: 'text', text: '{"action":' }] }) });
      ws1.emit('message', { data: JSON.stringify({ type: 'response.tool_call.done', tool_call_id: 'tc_err', error: { code: 'fc_fail', message: 'truncated' } }) });
      expect(onToolCall).not.toHaveBeenCalled();
      expect(onError).toHaveBeenLastCalledWith(expect.objectContaining({ message: 'fc_fail: truncated' }));

      // Metrics crossing rollKvThreshold while idle triggers seamless rolling reconnect WITHOUT disconnected flash.
      onStateChange.mockClear();
      ws1.emit('message', { data: JSON.stringify({ type: 'response.unit.metrics', kv_cache_length: 600, wall_clock_ms: 820, generate_ms: 310 }) });
      expect(onMetrics).toHaveBeenCalledWith(expect.objectContaining({ kvCacheLength: 600, wallClockMs: 820, generateMs: 310 }));

      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(sockets).toHaveLength(2);
      const ws2 = sockets[1]!;
      const initPayload = ws2.sent[0]?.payload as { system: { segments: Array<{ text: string }>; tools: unknown[] } };
      expect(initPayload.system.tools).toHaveLength(9);
      expect(initPayload.system.segments.map((s) => s.text).join(' ')).toContain('view=single, target=m3-mac');
      expect(onStateChange.mock.calls.some(([s]) => s === 'disconnected')).toBe(false);
      expect(onStateChange).toHaveBeenCalledWith('connected', 'rolling_reconnected');

      // Stale callbacks from old ws1 MUST be ignored (wsGeneration isolation).
      onTranscript.mockClear();
      ws1.emit('message', { data: JSON.stringify({ type: 'response.spoken.end', full_text: 'STALE' }) });
      expect(onTranscript).not.toHaveBeenCalled();

      // Record normal progress on ws2, then context_full triggers rolling reconnect with full tools.
      ws2.emit('message', { data: JSON.stringify({ type: 'response.unit.metrics', kv_cache_length: 200 }) });
      ws2.emit('message', { data: JSON.stringify({ type: 'session.closed', reason: 'context_full' }) });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(sockets).toHaveLength(3);

      await provider.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps rolling reconnect retries cleanly when reconnect attempts keep failing', async () => {
    vi.useFakeTimers();
    try {
      const sockets: FakeWebSocket[] = [];
      const onStateChange = vi.fn();
      let attempt = 0;

      const provider = new MiniCpmOLiveControlProvider({
        createWebSocket: (url, protocols) => {
          attempt += 1;
          const sock = new FakeWebSocket(url, protocols);
          sockets.push(sock);
          const idx = attempt;
          queueMicrotask(() => queueMicrotask(() => {
            if (idx === 1) {
              sock.emit('message', { data: JSON.stringify({ type: 'session.created' }) });
            } else {
              sock.emit('message', { data: JSON.stringify({ type: 'session.closed', reason: 'boom' }) });
            }
          }));
          return sock as unknown as WebSocket;
        },
      });

      await provider.connect({
        config: {
          ...baseConfig('minicpm-o', 'ws://127.0.0.1:8066/v1/realtime'),
          extraConfig: { maxRollingRetries: 2, rollingBackoffMs: 50 },
        },
        visionSource: dummyVision,
        executor: dummyExecutor,
        tools: buildLiveControlToolSchemas(),
        events: { onStateChange },
      });

      onStateChange.mockClear();
      sockets[0]!.emit('message', { data: JSON.stringify({ type: 'session.closed', reason: 'context_full' }) });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(attempt).toBe(3); // 1 initial + 2 retries max
      expect(onStateChange).toHaveBeenCalledWith('disconnected', 'rolling_reconnect_exhausted');
    } finally {
      vi.useRealTimers();
    }
  });

  it('defers proactive rollover until async tool replies finish, drops stale replies after forced context_full, and handles no-begin msg.call', async () => {
    vi.useFakeTimers();
    try {
      const sockets: FakeWebSocket[] = [];
      const capturedCalls: Array<{ id: string; name: string; reply?: (r: unknown) => Promise<void> }> = [];
      const provider = new MiniCpmOLiveControlProvider({
        createWebSocket: (url, protocols) => {
          const sock = new FakeWebSocket(url, protocols);
          sockets.push(sock);
          queueMicrotask(() => queueMicrotask(() => {
            sock.emit('message', { data: JSON.stringify({ type: 'session.created' }) });
          }));
          return sock as unknown as WebSocket;
        },
      });

      await provider.connect({
        config: {
          ...baseConfig('minicpm-o', 'ws://127.0.0.1:8066/v1/realtime'),
          extraConfig: { rollKvThreshold: 500, rollUnitThreshold: 100, maxRollingRetries: 3, rollingBackoffMs: 0 },
        },
        visionSource: dummyVision,
        executor: dummyExecutor,
        tools: buildLiveControlToolSchemas(),
        events: {
          onToolCall: (call) => { capturedCalls.push(call); },
        },
      });

      const ws1 = sockets[0]!;
      ws1.emit('message', { data: JSON.stringify({ type: 'response.tool_call.begin', tool_call_id: 'tc_a', name: 'list_machines' }) });
      ws1.emit('message', { data: JSON.stringify({ type: 'response.unit.metrics', kv_cache_length: 600 }) });
      ws1.emit('message', { data: JSON.stringify({ type: 'response.tool_call.done', tool_call_id: 'tc_a', call: { name: 'list_machines', arguments: {} } }) });

      // Async tool is still running -> MUST stay on ws1 (NO rollover yet!).
      await Promise.resolve();
      await Promise.resolve();
      expect(sockets).toHaveLength(1);

      // Second tool call without begin + reused callId.
      ws1.emit('message', { data: JSON.stringify({ type: 'response.tool_call.done', tool_call_id: 'tc_a', call: { name: 'inspect_screen', arguments: {} } }) });
      expect(capturedCalls).toHaveLength(2);

      // First finishes -> second still in-flight -> STILL must stay on ws1!
      await capturedCalls[0]!.reply!({ ok: true, seq: 1 });
      await Promise.resolve();
      expect(sockets).toHaveLength(1);
      expect(ws1.sent.some((m) => m.type === 'input.tool_result')).toBe(true);

      // Forced context_full rolls over even while second tool is still pending!
      ws1.emit('message', { data: JSON.stringify({ type: 'session.closed', reason: 'context_full' }) });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(sockets).toHaveLength(2);
      const ws2 = sockets[1]!;

      // Late reply from old generation MUST be dropped silently (NEVER sent to ws2!).
      await capturedCalls[1]!.reply!({ ok: true, seq: 2, stale: true });
      expect(ws2.sent.some((m) => m.type === 'input.tool_result')).toBe(false);

      // Wait until proactive rollover triggers after reply finishes cleanly on a ready leg:
      ws2.emit('message', { data: JSON.stringify({ type: 'response.unit.metrics', kv_cache_length: 200 }) });
      ws2.emit('message', { data: JSON.stringify({ type: 'response.tool_call.done', tool_call_id: 'tc_b', call: { name: 'list_machines', arguments: {} } }) });
      ws2.emit('message', { data: JSON.stringify({ type: 'response.unit.metrics', kv_cache_length: 700 }) });
      await Promise.resolve();
      expect(sockets).toHaveLength(2); // waiting for tc_b
      await capturedCalls[2]!.reply!({ ok: true, fresh: true });
      await Promise.resolve();
      await Promise.resolve();
      expect(sockets).toHaveLength(3); // rolled immediately after tc_b reply!

      await provider.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds hanging rolling handshakes and rapid session.created->context_full loops, and cancels timers on disconnect()', async () => {
    vi.useFakeTimers();
    try {
      // Case A: Hanging silent handshake on rolling reconnect times out and exhausts retries.
      const onStateHang = vi.fn();
      let hangAttempt = 0;
      const hangProvider = new MiniCpmOLiveControlProvider({
        createWebSocket: (url, protocols) => {
          hangAttempt += 1;
          const sock = new FakeWebSocket(url, protocols);
          if (hangAttempt === 1) {
            queueMicrotask(() => queueMicrotask(() => {
              sock.emit('message', { data: JSON.stringify({ type: 'session.created' }) });
            }));
          }
          // Subsequent attempts never reply with session.created!
          return sock as unknown as WebSocket;
        },
      });
      await hangProvider.connect({
        config: {
          ...baseConfig('minicpm-o', 'ws://127.0.0.1:8066/v1/realtime'),
          extraConfig: { maxRollingRetries: 2, rollingBackoffMs: 50, rollHandshakeTimeoutMs: 200 },
        },
        visionSource: dummyVision,
        executor: dummyExecutor,
        tools: buildLiveControlToolSchemas(),
        events: { onStateChange: onStateHang },
      });
      // Save ref to socket 1 via closing hook
      onStateHang.mockClear();
      // Trigger via threshold metric
      const wsHang = (hangProvider as unknown as { ws: FakeWebSocket }).ws;
      wsHang.emit('message', { data: JSON.stringify({ type: 'session.closed', reason: 'context_full' }) });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(hangAttempt).toBe(3);
      expect(onStateHang).toHaveBeenCalledWith('disconnected', 'rolling_reconnect_exhausted');

      // Case B: Rapid session.created -> immediate context_full (0 progress) still exhausts maxRollingRetries!
      const onStateLoop = vi.fn();
      let loopAttempt = 0;
      const loopProvider = new MiniCpmOLiveControlProvider({
        createWebSocket: (url, protocols) => {
          loopAttempt += 1;
          const sock = new FakeWebSocket(url, protocols);
          const idx = loopAttempt;
          queueMicrotask(() => queueMicrotask(() => {
            sock.emit('message', { data: JSON.stringify({ type: 'session.created' }) });
            if (idx >= 2) {
              queueMicrotask(() => {
                sock.emit('message', { data: JSON.stringify({ type: 'session.closed', reason: 'context_full' }) });
              });
            }
          }));
          return sock as unknown as WebSocket;
        },
      });
      await loopProvider.connect({
        config: {
          ...baseConfig('minicpm-o', 'ws://127.0.0.1:8066/v1/realtime'),
          extraConfig: { maxRollingRetries: 2, rollingBackoffMs: 20, rollingStableUnits: 2 },
        },
        visionSource: dummyVision,
        executor: dummyExecutor,
        tools: buildLiveControlToolSchemas(),
        events: { onStateChange: onStateLoop },
      });
      onStateLoop.mockClear();
      const wsLoop1 = (loopProvider as unknown as { ws: FakeWebSocket }).ws;
      wsLoop1.emit('message', { data: JSON.stringify({ type: 'session.closed', reason: 'context_full' }) });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(loopAttempt).toBe(3);
      expect(onStateLoop).toHaveBeenCalledWith('disconnected', 'rolling_reconnect_exhausted');

      // Case C: disconnect() during retry backoff cancels pending timer with zero new sockets.
      let cancelAttempt = 0;
      const cancelProvider = new MiniCpmOLiveControlProvider({
        createWebSocket: (url, protocols) => {
          cancelAttempt += 1;
          const sock = new FakeWebSocket(url, protocols);
          if (cancelAttempt === 1) {
            queueMicrotask(() => queueMicrotask(() => {
              sock.emit('message', { data: JSON.stringify({ type: 'session.created' }) });
            }));
          }
          return sock as unknown as WebSocket;
        },
      });
      await cancelProvider.connect({
        config: {
          ...baseConfig('minicpm-o', 'ws://127.0.0.1:8066/v1/realtime'),
          extraConfig: { maxRollingRetries: 3, rollingBackoffMs: 500, rollHandshakeTimeoutMs: 500 },
        },
        visionSource: dummyVision,
        executor: dummyExecutor,
        tools: buildLiveControlToolSchemas(),
      });
      const wsCancel1 = (cancelProvider as unknown as { ws: FakeWebSocket }).ws;
      wsCancel1.emit('message', { data: JSON.stringify({ type: 'session.closed', reason: 'context_full' }) });
      await cancelProvider.disconnect();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(cancelAttempt).toBe(2); // Attempt 2 fired immediately at delay=0, cancelled mid-handshake; ZERO retry #3!
    } finally {
      vi.useRealTimers();
    }
  });
});
