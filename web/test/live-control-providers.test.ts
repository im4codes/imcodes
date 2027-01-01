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
import { prepareToolResultPayload } from '../src/lib/live-control/providers/tool-result-format.js';
import {
  AssistantTranscriptStreamSanitizer,
  sanitizeAssistantTranscriptText,
} from '../src/lib/live-control/providers/transcript-sanitizer.js';
import { liveControlFleetRegistry } from '../src/lib/live-control/fleet-registry.js';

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
          extraConfig: { rollKvThreshold: 500, rollUnitThreshold: 10, maxRollingRetries: 2, rollingBackoffMs: 100, rollingReleaseDelayMs: 0 },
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
          extraConfig: { maxRollingRetries: 2, rollingBackoffMs: 50, rollingReleaseDelayMs: 0 },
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
          extraConfig: { rollKvThreshold: 500, rollUnitThreshold: 100, maxRollingRetries: 3, rollingBackoffMs: 0, rollingReleaseDelayMs: 0 },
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
          extraConfig: { maxRollingRetries: 2, rollingBackoffMs: 50, rollHandshakeTimeoutMs: 200, rollingReleaseDelayMs: 0 },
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
          extraConfig: { maxRollingRetries: 2, rollingBackoffMs: 20, rollingStableUnits: 2, rollingReleaseDelayMs: 0 },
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
          extraConfig: { maxRollingRetries: 3, rollingBackoffMs: 500, rollHandshakeTimeoutMs: 500, rollingReleaseDelayMs: 0 },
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

  it('sanitizes inspect_screen base64 payloads without mutating inputs, handles circular refs/data URLs/JSON strings, and deduplicates/caps extracted frames at 4', () => {
    const bigBase64 = 'A'.repeat(84_000);
    const pngDataUrl = `data:image/png;base64,${'B'.repeat(120)}`;
    const jpegDataUrl = `data:image/jpeg;base64,${'C'.repeat(120)}`;
    const rawResult: Record<string, unknown> = {
      ok: true,
      targetId: 'm3-mac',
      width: 1440,
      height: 900,
      physicalWidth: 2880,
      physicalHeight: 1800,
      capturedAt: 1_700_000_000_000,
      image: {
        targetId: 'm3-mac',
        width: 1440,
        height: 900,
        mimeType: 'image/jpeg',
        dataBase64: bigBase64,
        capturedAt: 1_700_000_000_000,
        label: 'Main',
      },
      uiTree: [{ role: 'button', name: 'Submit', preview: pngDataUrl }],
      nested: { raw: { dataBase64: 'ZGF0YS1ub3QtYS1mcmFtZQ==', note: jpegDataUrl } },
    };
    const snapshot = structuredClone(rawResult);
    const prepared = prepareToolResultPayload(rawResult);

    // Caller object MUST remain unmutated.
    expect(rawResult).toEqual(snapshot);
    expect(prepared.serialized).not.toContain(bigBase64);
    expect(prepared.serialized).not.toContain('dataBase64');
    expect(prepared.serialized).not.toContain('data:image/');
    expect(prepared.serialized).toContain('[image_base64_omitted]');
    const parsed = JSON.parse(prepared.serialized) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      ok: true,
      targetId: 'm3-mac',
      width: 1440,
      height: 900,
      physicalWidth: 2880,
      physicalHeight: 1800,
      capturedAt: 1_700_000_000_000,
      image: {
        targetId: 'm3-mac',
        width: 1440,
        height: 900,
        mimeType: 'image/jpeg',
        capturedAt: 1_700_000_000_000,
        label: 'Main',
        omittedBase64: true,
      },
      nested: { raw: { note: '[image_base64_omitted]', omittedBase64: true } },
    });
    expect(prepared.extractedFrames).toHaveLength(1);
    expect(prepared.extractedFrames[0]).toMatchObject({
      targetId: 'm3-mac',
      mimeType: 'image/jpeg',
      dataBase64: bigBase64,
    });

    // Top-level JSON string containing base64 is sanitized & re-stringified; plain text is preserved.
    const jsonStr = prepareToolResultPayload(JSON.stringify(rawResult));
    expect(jsonStr.serialized).not.toContain(bigBase64);
    expect(jsonStr.serialized).not.toContain('data:image/');
    expect(jsonStr.extractedFrames).toHaveLength(1);
    const plain = prepareToolResultPayload('plain tool output');
    expect(plain.serialized).toBe('plain tool output');
    expect(plain.extractedFrames).toHaveLength(0);
    const badJson = prepareToolResultPayload(`not json ${jpegDataUrl}`);
    expect(badJson.serialized).toBe('not json [image_base64_omitted]');

    // Circular refs never throw.
    const circular: Record<string, unknown> = { ok: true, note: pngDataUrl };
    circular.self = circular;
    const circOut = prepareToolResultPayload(circular);
    expect(circOut.serialized).toContain('[circular]');
    expect(circOut.serialized).not.toContain('data:image/');

    // Deduplicates by targetId keeping newest capturedAt, and caps at 4 newest frames.
    const manyFrames = prepareToolResultPayload({
      frames: [
        { targetId: 't1', width: 10, height: 10, mimeType: 'image/jpeg', dataBase64: 'OLD1', capturedAt: 10 },
        { targetId: 't1', width: 10, height: 10, mimeType: 'image/jpeg', dataBase64: 'NEW1', capturedAt: 20 },
        { targetId: 't2', width: 10, height: 10, mimeType: 'image/jpeg', dataBase64: 'F2', capturedAt: 30 },
        { targetId: 't3', width: 10, height: 10, mimeType: 'image/jpeg', dataBase64: 'F3', capturedAt: 40 },
        { targetId: 't4', width: 10, height: 10, mimeType: 'image/jpeg', dataBase64: 'F4', capturedAt: 50 },
        { targetId: 't5', width: 10, height: 10, mimeType: 'image/jpeg', dataBase64: 'F5', capturedAt: 60 },
      ],
    });
    expect(manyFrames.extractedFrames).toHaveLength(4);
    expect(manyFrames.extractedFrames.map((f) => f.targetId)).toEqual(['t2', 't3', 't4', 't5']);
    expect(manyFrames.serialized).not.toContain('OLD1');
    expect(manyFrames.serialized).not.toContain('F5');
  });

  it('routes extracted inspect_screen frames to native vision channels across all 3 providers and blocks video frames in MiniCPM-o audio mode and stale WS gens', async () => {
    const frameB64 = 'R'.repeat(80_000);
    const inspectResult = {
      ok: true,
      targetId: 'm3-mac',
      width: 1440,
      height: 900,
      physicalWidth: 2880,
      physicalHeight: 1800,
      capturedAt: Date.now(),
      image: {
        targetId: 'm3-mac',
        width: 1440,
        height: 900,
        mimeType: 'image/jpeg',
        dataBase64: frameB64,
        capturedAt: Date.now(),
      },
      uiTree: [{ role: 'button', name: 'OK' }],
    };

    // 1. MiniCPM-o omni mode: both reply() and sendToolResult() strip base64 and cache frame for next unit.
    vi.useFakeTimers();
    try {
      const omniSockets: FakeWebSocket[] = [];
      let capturedReply!: (res: unknown) => Promise<void>;
      const omniProvider = new MiniCpmOLiveControlProvider({
        createWebSocket: (url, protocols) => {
          const sock = new FakeWebSocket(url, protocols);
          omniSockets.push(sock);
          queueMicrotask(() => queueMicrotask(() => {
            sock.emit('message', { data: JSON.stringify({ type: 'session.created' }) });
          }));
          return sock as unknown as WebSocket;
        },
      });
      await omniProvider.connect({
        config: { ...baseConfig('minicpm-o', 'ws://127.0.0.1:8066/v1/realtime'), extraConfig: { inputMode: 'omni', rollingReleaseDelayMs: 0 } },
        visionSource: dummyVision,
        executor: dummyExecutor,
        tools: buildLiveControlToolSchemas(),
        events: { onToolCall: (call) => { if (call.reply) capturedReply = call.reply; } },
      });
      const wsOmni = omniSockets[0]!;
      wsOmni.emit('message', {
        data: JSON.stringify({ type: 'response.tool_call.done', tool_call_id: 'tc_img', name: 'inspect_screen', arguments: '{}' }),
      });
      await capturedReply(inspectResult);
      const replyMsg = wsOmni.sent.find((m) => m.type === 'input.tool_result' && m.tool_call_id === 'tc_img');
      expect(replyMsg).toBeDefined();
      expect(String(replyMsg!.content)).not.toContain(frameB64);
      expect(String(replyMsg!.content)).not.toContain('dataBase64');
      expect(JSON.parse(String(replyMsg!.content))).toMatchObject({
        ok: true,
        width: 1440,
        height: 900,
        uiTree: [{ role: 'button', name: 'OK' }],
        image: { omittedBase64: true },
      });
      await vi.advanceTimersByTimeAsync(1_000);
      const unitMsg = wsOmni.sent.find((m) => m.type === 'input.append');
      expect(((unitMsg?.input as Record<string, unknown>)?.video_frames as string[])).toEqual([frameB64]);

      // Direct sendToolResult() also strips base64 and caches frame.
      await omniProvider.sendToolResult('tc_direct', inspectResult);
      const directMsg = wsOmni.sent.find((m) => m.type === 'input.tool_result' && m.tool_call_id === 'tc_direct');
      expect(String(directMsg!.content)).not.toContain(frameB64);
      expect(JSON.parse(String(directMsg!.content))).toMatchObject({ image: { omittedBase64: true } });

      // Stale WS generation drops BOTH frame caching and tool_result send.
      let staleReply!: (res: unknown) => Promise<void>;
      const staleSockets: FakeWebSocket[] = [];
      const staleProvider = new MiniCpmOLiveControlProvider({
        createWebSocket: (url, protocols) => {
          const sock = new FakeWebSocket(url, protocols);
          staleSockets.push(sock);
          queueMicrotask(() => queueMicrotask(() => {
            sock.emit('message', { data: JSON.stringify({ type: 'session.created' }) });
          }));
          return sock as unknown as WebSocket;
        },
      });
      await staleProvider.connect({
        config: { ...baseConfig('minicpm-o', 'ws://127.0.0.1:8066/v1/realtime'), extraConfig: { inputMode: 'omni', rollingReleaseDelayMs: 0 } },
        visionSource: dummyVision,
        executor: dummyExecutor,
        tools: buildLiveControlToolSchemas(),
        events: { onToolCall: (call) => { if (call.reply) staleReply = call.reply; } },
      });
      const wsStale1 = staleSockets[0]!;
      wsStale1.emit('message', {
        data: JSON.stringify({ type: 'response.tool_call.done', tool_call_id: 'tc_stale', name: 'inspect_screen', arguments: '{}' }),
      });
      wsStale1.emit('message', { data: JSON.stringify({ type: 'session.closed', reason: 'context_full' }) });
      await vi.advanceTimersByTimeAsync(10);
      expect(staleSockets.length).toBeGreaterThanOrEqual(2);
      const wsStale2 = staleSockets[1]!;
      const sentBefore = wsStale1.sent.length + wsStale2.sent.length;
      const sendVisionSpy = vi.spyOn(staleProvider, 'sendVisionFrame');
      await staleReply(inspectResult);
      expect(sendVisionSpy).not.toHaveBeenCalled();
      expect(wsStale1.sent.length + wsStale2.sent.length).toBe(sentBefore);
      await staleProvider.disconnect();
      await omniProvider.disconnect();

      // 2. MiniCPM-o audio-only mode: strips base64 and NEVER emits video_frames on unit ticks.
      const audioSockets: FakeWebSocket[] = [];
      let audioReply!: (res: unknown) => Promise<void>;
      const audioProvider = new MiniCpmOLiveControlProvider({
        createWebSocket: (url, protocols) => {
          const sock = new FakeWebSocket(url, protocols);
          audioSockets.push(sock);
          queueMicrotask(() => queueMicrotask(() => {
            sock.emit('message', { data: JSON.stringify({ type: 'session.created' }) });
          }));
          return sock as unknown as WebSocket;
        },
      });
      await audioProvider.connect({
        config: { ...baseConfig('minicpm-o', 'ws://127.0.0.1:8066/v1/realtime'), extraConfig: { inputMode: 'audio', rollingReleaseDelayMs: 0 } },
        visionSource: dummyVision,
        executor: dummyExecutor,
        tools: buildLiveControlToolSchemas(),
        events: { onToolCall: (call) => { if (call.reply) audioReply = call.reply; } },
      });
      const wsAudio = audioSockets[0]!;
      wsAudio.emit('message', {
        data: JSON.stringify({ type: 'response.tool_call.done', tool_call_id: 'tc_audio', name: 'inspect_screen', arguments: '{}' }),
      });
      await audioReply(inspectResult);
      await audioProvider.sendToolResult('tc_audio_direct', inspectResult);
      await audioProvider.sendVisionFrame(inspectResult.image);
      await vi.advanceTimersByTimeAsync(1_000);
      for (const msg of wsAudio.sent.filter((m) => m.type === 'input.tool_result')) {
        expect(String(msg.content)).not.toContain(frameB64);
        expect(String(msg.content)).not.toContain('dataBase64');
      }
      const audioUnit = wsAudio.sent.find((m) => m.type === 'input.append');
      expect(audioUnit).toBeDefined();
      expect((audioUnit!.input as Record<string, unknown>)).not.toHaveProperty('video_frames');
      await audioProvider.disconnect();
    } finally {
      vi.useRealTimers();
    }

    // 3. OpenAI Realtime: sends input_image via sendVisionFrame BEFORE function_call_output + response.create.
    let wsOai!: FakeWebSocket;
    const oaiProvider = new OpenAiRealtimeLiveControlProvider({
      createWebSocket: (url, protocols) => {
        wsOai = new FakeWebSocket(url, protocols);
        queueMicrotask(() => queueMicrotask(() => {
          wsOai.emit('message', { data: JSON.stringify({ type: 'session.updated' }) });
        }));
        return wsOai as unknown as WebSocket;
      },
    });
    await oaiProvider.connect({
      config: { ...baseConfig('openai-realtime', 'wss://api.openai.com/v1/realtime'), model: 'gpt-realtime' },
      apiKey: 'sk-test',
      visionSource: dummyVision,
      executor: dummyExecutor,
      tools: buildLiveControlToolSchemas(),
    });
    wsOai.sent.length = 0;
    await oaiProvider.sendToolResult('call_oai_1', inspectResult);
    expect(wsOai.sent).toHaveLength(3);
    expect(wsOai.sent[0]).toMatchObject({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_image', image_url: `data:image/jpeg;base64,${frameB64}` }],
      },
    });
    expect(wsOai.sent[1]).toMatchObject({
      type: 'conversation.item.create',
      item: { type: 'function_call_output', call_id: 'call_oai_1' },
    });
    const oaiOutput = String((wsOai.sent[1]!.item as Record<string, unknown>).output);
    expect(oaiOutput).not.toContain(frameB64);
    expect(oaiOutput).not.toContain('dataBase64');
    expect(JSON.parse(oaiOutput)).toMatchObject({
      ok: true,
      width: 1440,
      height: 900,
      uiTree: [{ role: 'button', name: 'OK' }],
      image: { omittedBase64: true },
    });
    expect(wsOai.sent[2]).toEqual({ type: 'response.create' });

    // 4. Gemini Live: sends realtimeInput.mediaChunks via sendVisionFrame BEFORE toolResponse.
    let wsGem!: FakeWebSocket;
    const gemProvider = new GeminiLiveControlProvider({
      createWebSocket: (url) => {
        wsGem = new FakeWebSocket(url);
        return wsGem as unknown as WebSocket;
      },
    });
    const gemConnect = gemProvider.connect({
      config: { ...baseConfig('gemini-live', 'wss://example.com/live'), model: '' },
      apiKey: 'gem-key',
      visionSource: dummyVision,
      executor: dummyExecutor,
      tools: buildLiveControlToolSchemas(),
    });
    await new Promise((r) => setTimeout(r, 10));
    wsGem.emit('message', { data: JSON.stringify({ setupComplete: {} }) });
    await gemConnect;
    wsGem.sent.length = 0;
    await gemProvider.sendToolResult('call_gem_1', inspectResult);
    expect(wsGem.sent).toHaveLength(2);
    expect(wsGem.sent[0]).toEqual({
      realtimeInput: {
        mediaChunks: [{ mimeType: 'image/jpeg', data: frameB64 }],
      },
    });
    const gemToolResp = wsGem.sent[1]!;
    expect(JSON.stringify(gemToolResp)).not.toContain(frameB64);
    expect(JSON.stringify(gemToolResp)).not.toContain('dataBase64');
    expect(
      (((gemToolResp.toolResponse as Record<string, unknown>).functionResponses as Array<{ response: { result: Record<string, unknown> } }>)[0]!.response.result),
    ).toMatchObject({
      ok: true,
      width: 1440,
      height: 900,
      uiTree: [{ role: 'button', name: 'OK' }],
      image: { omittedBase64: true },
    });
  });

  it('sanitizes leaked tool-call XML fragments in both whole-text and streaming modes without harming natural prose or commit SHAs', () => {
    // 1. Real repro string inline and inside surrounding speech.
    expect(sanitizeAssistantTranscriptText('7b4586da72c6a7</param><param name="include_ui_tree">')).toBe('');
    expect(sanitizeAssistantTranscriptText('好的，7b4586da72c6a7</param><param name="include_ui_tree">true</param></function>正在查看')).toBe('好的，正在查看');
    expect(sanitizeAssistantTranscriptText('Done. </param><tool_call name="x">{}</tool_call>')).toBe('Done.');
    expect(sanitizeAssistantTranscriptText('好的，我看一下。</function>')).toBe('好的，我看一下。');
    expect(sanitizeAssistantTranscriptText('正在检查<param name="include_ui')).toBe('正在检查');
    expect(sanitizeAssistantTranscriptText('正在检查</func')).toBe('正在检查');
    expect(sanitizeAssistantTranscriptText('a <function="bad">payload')).toBe('a');
    expect(sanitizeAssistantTranscriptText('前文 <param name="a" /> 后文')).toBe('前文 后文');
    expect(sanitizeAssistantTranscriptText('a\n<param name="x">1</param>\nb')).toBe('a\n\nb');

    // 2. Preserves natural text, math operators, CJK brackets, non-tool tags, and prose hex SHAs.
    const cleanProse = 'a < b and c > d, 1 < 2 < 3, 3 < 5 && 10 > 2, 中文《标题》正常输出';
    expect(sanitizeAssistantTranscriptText(cleanProse)).toBe(cleanProse);
    expect(sanitizeAssistantTranscriptText('commit 7b4586da72c6a7 pushed')).toBe('commit 7b4586da72c6a7 pushed');
    expect(sanitizeAssistantTranscriptText('use <parameters> or <p> tags')).toBe('use <parameters> or <p> tags');

    // 3. Cross-delta splits inside tags and between hex token and closing tag.
    const s1 = new AssistantTranscriptStreamSanitizer();
    const out1 = [
      '好的，',
      '<pa',
      'ram name="include_ui_tree">true</par',
      'am></function>',
      '正在查看',
    ].map((d) => s1.pushDelta(d)).join('');
    expect(out1).toBe('好的，正在查看');
    expect(s1.finish()).toBe('');

    // 2-way and 3-way hex + closing tag splits.
    const s2 = new AssistantTranscriptStreamSanitizer();
    expect(s2.pushDelta('7b4586da72c6a7')).toBe('');
    expect(s2.pushDelta('</param><param name="include_ui_tree">')).toBe('');
    expect(s2.finish()).toBe('');

    const s3 = new AssistantTranscriptStreamSanitizer();
    expect(s3.pushDelta('7b4586da72c6a7')).toBe('');
    expect(s3.pushDelta('</pa')).toBe('');
    expect(s3.pushDelta('ram>')).toBe('');
    expect(s3.finish()).toBe('');

    // Normal hex commit SHA split across deltas flushes intact when NOT followed by a tool close tag.
    const s4 = new AssistantTranscriptStreamSanitizer();
    const out4 = [
      '已推送 7b4586da',
      '72c6a7',
      ' 到 dev',
    ].map((d) => s4.pushDelta(d)).join('') + s4.finish();
    expect(out4).toBe('已推送 7b4586da72c6a7 到 dev');

    // Hex SHA right at end of turn (no close tag) flushes intact on finish().
    const s5 = new AssistantTranscriptStreamSanitizer();
    expect(s5.pushDelta('commit 7b4586da72c6a7')).toBe('commit ');
    expect(s5.finish()).toBe('7b4586da72c6a7');

    // Split math '<' flushes cleanly.
    const s6 = new AssistantTranscriptStreamSanitizer();
    expect(s6.pushDelta('a <') + s6.pushDelta(' b') + s6.finish()).toBe('a < b');

    // Partial tag at end of turn is dropped on finish().
    const s7 = new AssistantTranscriptStreamSanitizer();
    expect(s7.pushDelta('正在处理<param name="x')).toBe('正在处理');
    expect(s7.finish()).toBe('');

    // Self-closing tag does not swallow following speech.
    const s8 = new AssistantTranscriptStreamSanitizer();
    expect(s8.pushDelta('开始<param name="x" />结束')).toBe('开始结束');

    // Audit Round 1 P0 counterexamples: internal ID splits, truncated close tags,
    // whitespace-only stripped output, prose punctuation protection, and cross-tag adjacency.
    const s9 = new AssistantTranscriptStreamSanitizer();
    expect(s9.pushDelta('7b45')).toBe('');
    expect(s9.pushDelta('86da72c6a7</param><param name="include_ui_tree">')).toBe('');
    expect(s9.finish()).toBe('');

    expect(sanitizeAssistantTranscriptText('好的，</')).toBe('好的，');
    const s10 = new AssistantTranscriptStreamSanitizer();
    expect(s10.pushDelta('好的，</')).toBe('好的，');
    expect(s10.finish()).toBe('');

    const s11 = new AssistantTranscriptStreamSanitizer();
    expect(s11.pushDelta('7b4586da72c6a7')).toBe('');
    expect(s11.pushDelta('</par')).toBe('');
    expect(s11.finish()).toBe('');

    expect(sanitizeAssistantTranscriptText('<tool_call>xx</tool_call>\n')).toBe('');
    expect(sanitizeAssistantTranscriptText('Done.</function>')).toBe('Done.');
    expect(sanitizeAssistantTranscriptText('Done.</param>')).toBe('Done.');
    expect(sanitizeAssistantTranscriptText('Checking now<param>x</param></function>')).toBe('Checking now');
    expect(sanitizeAssistantTranscriptText('<param name="x" />Hi<param>y</param>')).toBe('Hi');
    expect(sanitizeAssistantTranscriptText('true</param>')).toBe('');
    expect(sanitizeAssistantTranscriptText('{"a":1}</param>')).toBe('');
    expect(sanitizeAssistantTranscriptText('"abc"</param>')).toBe('');
    expect(sanitizeAssistantTranscriptText('wall_grid</param>')).toBe('');

    const s12 = new AssistantTranscriptStreamSanitizer();
    expect(s12.pushDelta('Checking now<param>x</param></function>')).toBe('Checking now');
    const s13 = new AssistantTranscriptStreamSanitizer();
    expect(s13.pushDelta('<param name="x" />Hi<param>y</param>')).toBe('Hi');

    // Ordinary short English words remain immediate; digit-bearing IDs and exact scalar literals
    // buffer for 1 delta and flush intact on the next non-closing delta or finish().
    const s14 = new AssistantTranscriptStreamSanitizer();
    expect(s14.pushDelta('done')).toBe('done');
    expect(s14.pushDelta(' facade')).toBe(' facade');
    expect(s14.pushDelta(' 10')).toBe(' ');
    expect(s14.pushDelta(' items')).toBe('10 items');
    expect(s14.pushDelta('true')).toBe('');
    expect(s14.pushDelta(' story')).toBe('true story');

    // Audit Round 2 P0 counterexamples: first-digit splits, EVERY 2-way split,
    // char-by-char streaming, mixed chunks, and split literal scalars (`true`, `false`, `null`).
    const realRepro = '7b4586da72c6a7</param><param name="include_ui_tree">';
    for (let cut = 1; cut < realRepro.length; cut += 1) {
      const s = new AssistantTranscriptStreamSanitizer();
      const got = s.pushDelta(realRepro.slice(0, cut)) + s.pushDelta(realRepro.slice(cut)) + s.finish();
      expect(got, `2-way split at ${cut}`).toBe('');
    }
    const charByChar = new AssistantTranscriptStreamSanitizer();
    let charOut = '';
    for (const ch of realRepro) charOut += charByChar.pushDelta(ch);
    charOut += charByChar.finish();
    expect(charOut).toBe('');

    const mixedRepro = ['7', 'b45', '86da', '72c6a7', '<', '/pa', 'ram>', '<param name="include_ui_tree">'];
    const sMixed = new AssistantTranscriptStreamSanitizer();
    expect(mixedRepro.map((d) => sMixed.pushDelta(d)).join('') + sMixed.finish()).toBe('');

    for (const scalar of ['true', 'false', 'null', 'undefined']) {
      const sScalar = new AssistantTranscriptStreamSanitizer();
      expect(sScalar.pushDelta(scalar) + sScalar.pushDelta('</param>') + sScalar.finish()).toBe('');
      const sScalarPartial = new AssistantTranscriptStreamSanitizer();
      expect(sScalarPartial.pushDelta(scalar) + sScalarPartial.pushDelta('</par') + sScalarPartial.finish()).toBe('');
    }

    // Positive prose, math, and SHA preservation across every 2-way split.
    for (const validSample of ['3 < 5 && 10 > 2', 'commit 7b4586da72c6a7 pushed', 'Done. true story']) {
      for (let cut = 1; cut < validSample.length; cut += 1) {
        const s = new AssistantTranscriptStreamSanitizer();
        const got = s.pushDelta(validSample.slice(0, cut)) + s.pushDelta(validSample.slice(cut)) + s.finish();
        expect(got, `valid split "${validSample}" at ${cut}`).toBe(validSample);
      }
    }

    // Linear-time guard: long continuous ASCII without '<' must never backtrack quadratically.
    const longAscii = 'a'.repeat(8192);
    const t0 = performance.now();
    expect(sanitizeAssistantTranscriptText(longAscii)).toBe(longAscii);
    expect(performance.now() - t0).toBeLessThan(15);
  });

  it('preserves full streamed prose in fleetRegistry when end/done frames omit full_text and replaces when authoritative full_text is present', async () => {
    vi.useFakeTimers();
    try {
      liveControlFleetRegistry.resetAccountState();
      let ws!: FakeWebSocket;
      const transcriptCalls: Array<[string, string, boolean]> = [];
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
        config: { ...baseConfig('minicpm-o', 'ws://127.0.0.1:8066/v1/realtime'), extraConfig: { rollingReleaseDelayMs: 0 } },
        visionSource: dummyVision,
        executor: dummyExecutor,
        tools: buildLiveControlToolSchemas(),
        events: {
          onTranscript: (role, text, final) => {
            transcriptCalls.push([role, text, final]);
            liveControlFleetRegistry.appendTranscript(role, text, final);
          },
        },
      });

      // 1. response.spoken.end with empty full_text MUST append tail before empty final.
      ws.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta', delta: 'commit 7b4586da72c6a7' }) });
      ws.emit('message', { data: JSON.stringify({ type: 'response.spoken.end', full_text: '' }) });
      expect(liveControlFleetRegistry.getState().transcript).toEqual([
        expect.objectContaining({ role: 'assistant', text: 'commit 7b4586da72c6a7', final: true }),
      ]);
      expect(transcriptCalls.at(-1)).toEqual(['assistant', '', true]);

      // 2. response.spoken.done with omitted text preserves full streamed prose + SHA.
      liveControlFleetRegistry.resetAccountState();
      transcriptCalls.length = 0;
      ws.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta', delta: 'sha 7b4586da72c6a7' }) });
      ws.emit('message', { data: JSON.stringify({ type: 'response.spoken.done' }) });
      expect(liveControlFleetRegistry.getState().transcript).toEqual([
        expect.objectContaining({ role: 'assistant', text: 'sha 7b4586da72c6a7', final: true }),
      ]);
      expect(transcriptCalls.at(-1)).toEqual(['assistant', '', true]);

      // 3. response.done with omitted text preserves full streamed prose + SHA.
      liveControlFleetRegistry.resetAccountState();
      transcriptCalls.length = 0;
      ws.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta', delta: 'ref 7b4586da72c6a7' }) });
      ws.emit('message', { data: JSON.stringify({ type: 'response.done' }) });
      expect(liveControlFleetRegistry.getState().transcript).toEqual([
        expect.objectContaining({ role: 'assistant', text: 'ref 7b4586da72c6a7', final: true }),
      ]);
      expect(transcriptCalls.at(-1)).toEqual(['assistant', '', true]);

      // 4. Authoritative non-empty full_text replaces the streamed text (does not append).
      liveControlFleetRegistry.resetAccountState();
      ws.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta', delta: 'commit 7b4586da72c6a7' }) });
      ws.emit('message', { data: JSON.stringify({ type: 'response.spoken.end', full_text: 'commit 7b4586da72c6a7 done' }) });
      expect(liveControlFleetRegistry.getState().transcript).toEqual([
        expect.objectContaining({ role: 'assistant', text: 'commit 7b4586da72c6a7 done', final: true }),
      ]);

      // 5. First-digit split, char-by-char repro, and split `true` + empty spoken.end leave zero transcript leakage.
      for (const chunks of [
        ['7', 'b4586da72c6a7</param><param name="include_ui_tree">'],
        Array.from('7b4586da72c6a7</param><param name="include_ui_tree">'),
        ['true', '</param>'],
      ]) {
        liveControlFleetRegistry.resetAccountState();
        transcriptCalls.length = 0;
        for (const chunk of chunks) {
          ws.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta', delta: chunk }) });
        }
        ws.emit('message', { data: JSON.stringify({ type: 'response.spoken.end', full_text: '' }) });
        expect(liveControlFleetRegistry.getState().transcript).toEqual([]);
        expect(transcriptCalls.at(-1)).toEqual(['assistant', '', true]);
      }

      // 6. Valid numeric/math/SHA streamed char-by-char with empty spoken.end preserves full text.
      for (const valid of ['3 < 5', 'commit 7b4586da72c6a7', 'Done. true story']) {
        liveControlFleetRegistry.resetAccountState();
        for (const ch of valid) {
          ws.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta', delta: ch }) });
        }
        ws.emit('message', { data: JSON.stringify({ type: 'response.spoken.end', full_text: '' }) });
        expect(liveControlFleetRegistry.getState().transcript).toEqual([
          expect.objectContaining({ role: 'assistant', text: valid, final: true }),
        ]);
      }

      await provider.disconnect();
      liveControlFleetRegistry.resetAccountState();
    } finally {
      vi.useRealTimers();
    }
  });

  it('wires transcript sanitization through MiniCPM-o deltas, finals, unit.committed, audio completion, and resets cleanly', async () => {
    vi.useFakeTimers();
    try {
      let ws!: FakeWebSocket;
      const onTranscript = vi.fn();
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
        config: { ...baseConfig('minicpm-o', 'ws://127.0.0.1:8066/v1/realtime'), extraConfig: { rollingReleaseDelayMs: 0 } },
        visionSource: dummyVision,
        executor: dummyExecutor,
        tools: buildLiveControlToolSchemas(),
        events: { onTranscript, onAudioChunk },
      });

      // Pure XML turn in spoken.delta + spoken.end emits NO empty delta and still signals final:true.
      ws.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta', delta: '7b4586da72c6a7</param><param name="include_ui_tree">' }) });
      expect(onTranscript).not.toHaveBeenCalled();
      ws.emit('message', { data: JSON.stringify({ type: 'response.spoken.end', full_text: '7b4586da72c6a7</param><param name="include_ui_tree">' }) });
      expect(onTranscript).toHaveBeenCalledTimes(1);
      expect(onTranscript).toHaveBeenCalledWith('assistant', '', true);

      // Pure XML turn WITH audio still finishes speaking on response.done.
      onTranscript.mockClear();
      ws.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta.audio', audio: 'QVVESU8=', sample_rate: 24000 }) });
      ws.emit('message', { data: JSON.stringify({ type: 'response.output.delta', kind: 'text', delta: '<function name="inspect">' }) });
      expect(onTranscript).not.toHaveBeenCalled();
      ws.emit('message', { data: JSON.stringify({ type: 'response.done', text: '<function name="inspect">x</function>' }) });
      expect(onTranscript).toHaveBeenCalledWith('assistant', '', true);

      // Cross-delta split across response.output.delta and response.unit.committed does NOT break suppression.
      onTranscript.mockClear();
      ws.emit('message', { data: JSON.stringify({ type: 'response.output.delta', kind: 'text', delta: '好的，<pa' }) });
      ws.emit('message', { data: JSON.stringify({ type: 'response.unit.committed', text: '7b4586da72c6a7</param>' }) });
      ws.emit('message', { data: JSON.stringify({ type: 'response.output.delta', kind: 'text', delta: 'ram name="a">1</param>继续' }) });
      expect(onTranscript.mock.calls).toEqual([
        ['assistant', '好的，', false],
        ['assistant', '继续', false],
      ]);

      // response.spoken.done finalizes cleanly with sanitized text.
      onTranscript.mockClear();
      ws.emit('message', { data: JSON.stringify({ type: 'response.spoken.done', text: '好的，</function>继续' }) });
      expect(onTranscript).toHaveBeenCalledWith('assistant', '好的，继续', true);

      // response.interrupted resets unclosed tag suppression so the next turn speaks normally.
      onTranscript.mockClear();
      ws.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta', delta: '<function name="broken">never closed' }) });
      expect(onTranscript).not.toHaveBeenCalled();
      ws.emit('message', { data: JSON.stringify({ type: 'response.interrupted' }) });
      ws.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta', delta: '已打断' }) });
      expect(onTranscript).toHaveBeenCalledWith('assistant', '已打断', false);

      // Explicit interrupt() closes oldWs, ignores stale frames on oldWs, and resets unclosed tag suppression on the rolled ws.
      onTranscript.mockClear();
      const oldWs = ws;
      ws.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta', delta: '<param name="stuck">x' }) });
      await provider.interrupt();
      expect(oldWs.closed).toBe(true);
      expect(ws).not.toBe(oldWs);
      oldWs.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta', delta: '不应出现' }) });
      expect(onTranscript).not.toHaveBeenCalled();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      ws.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta', delta: '恢复正常' }) });
      expect(onTranscript).toHaveBeenCalledWith('assistant', '恢复正常', false);

      // Real math & CJK prose passes untouched.
      onTranscript.mockClear();
      ws.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta', delta: '结果 3 < 5 且 《报告》已推送 7b4586da72c6a7 到 dev' }) });
      expect(onTranscript).toHaveBeenCalledWith('assistant', '结果 3 < 5 且 《报告》已推送 7b4586da72c6a7 到 dev', false);

      await provider.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });
});
