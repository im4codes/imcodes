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

  it('implements MiniCPM-o 5.5 single audio-unit clock with placeholder frame, no video-triggered pad, and tool_call_id loop', async () => {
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

      // sendVisionFrame alone must NOT emit an extra audio-padded unit.
      await provider.sendVisionFrame({
        targetId: 'host-1', width: 960, height: 540, mimeType: 'image/jpeg', dataBase64: 'SlBFRw==', capturedAt: 1,
      });
      expect(ws.sent).toHaveLength(1);

      // Single clock tick emits exactly one unit carrying audio + latest frame.
      vi.advanceTimersByTime(1_000);
      expect(ws.sent).toHaveLength(2);
      expect(ws.sent[1]?.type).toBe('input.append');
      const inp = ws.sent[1]?.input as Record<string, unknown>;
      expect(inp.video_frames).toEqual(['SlBFRw==']);
      expect(typeof inp.audio).toBe('string');

      ws.emit('message', { data: JSON.stringify({ type: 'response.spoken.delta.audio', audio: 'QVVESU8=', sample_rate: 24000 }) });
      expect(onAudioChunk).toHaveBeenCalledWith('QVVESU8=', 24000);

      ws.emit('message', { data: JSON.stringify({ type: 'response.tool_call.begin', tool_call_id: 'tc_42', name: 'list_machines' }) });
      ws.emit('message', { data: JSON.stringify({ type: 'response.tool_call.delta', tool_call_id: 'tc_42', delta: '{}' }) });
      ws.emit('message', { data: JSON.stringify({ type: 'response.tool_call.done', tool_call_id: 'tc_42' }) });
      expect(onToolCall).toHaveBeenCalledWith({ id: 'tc_42', name: 'list_machines', args: {} });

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
      config: { ...baseConfig('gemini-live', 'wss://example.com/live'), model: 'gemini-2.5-flash-native-audio-preview-12-25' },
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
    expect(setup.model).toBe('models/gemini-2.5-flash-native-audio-preview-12-25');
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
});
