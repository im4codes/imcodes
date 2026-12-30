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

  constructor(public readonly url: string) {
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
  model: 'test-model',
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
    expect(createLiveControlProvider('openai-realtime').providerType).toBe('openai-realtime');
    expect(createLiveControlProvider('gemini-live').providerType).toBe('gemini-live');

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

  it('encodes MiniCPM-o session.init, audio/vision append, tool loop, and interruption', async () => {
    let ws!: FakeWebSocket;
    const onAudioChunk = vi.fn();
    const onTranscript = vi.fn();
    const onToolCall = vi.fn();
    const onStateChange = vi.fn();

    const provider = new MiniCpmOLiveControlProvider({
      createWebSocket: (url) => {
        ws = new FakeWebSocket(url);
        return ws as unknown as WebSocket;
      },
    });
    await provider.connect({
      config: baseConfig('minicpm-o', 'https://192.168.2.70:9529'),
      visionSource: dummyVision,
      executor: dummyExecutor,
      tools: buildLiveControlToolSchemas(),
      events: { onAudioChunk, onTranscript, onToolCall, onStateChange },
    });

    expect(ws.url).toBe('wss://192.168.2.70:9529/v1/realtime');
    expect(ws.sent[0]?.type).toBe('session.init');
    expect(ws.sent[0]?.fc_duplex).toBe(true);

    await provider.sendAudioChunk('AAAA', 16000);
    await provider.sendVisionFrame({
      targetId: 'host-1',
      width: 960,
      height: 540,
      mimeType: 'image/jpeg',
      dataBase64: 'BBBB',
      capturedAt: 1,
    });
    ws.emit('message', {
      data: JSON.stringify({
        type: 'response.spoken.delta',
        text: 'hello',
        audio: 'CCCC',
        sample_rate: 24000,
      }),
    });
    ws.emit('message', {
      data: JSON.stringify({
        type: 'response.tool_call.end',
        call_id: 'tc_1',
        name: 'list_machines',
        arguments: '{}',
      }),
    });
    ws.emit('message', { data: JSON.stringify({ type: 'response.interrupted' }) });

    expect(onTranscript).toHaveBeenCalledWith('assistant', 'hello', false);
    expect(onAudioChunk).toHaveBeenCalledWith('CCCC', 24000);
    expect(onToolCall).toHaveBeenCalledWith({ id: 'tc_1', name: 'list_machines', args: {} });
    expect(onStateChange).toHaveBeenCalledWith('connected', 'interrupted');

    await provider.sendToolResult('tc_1', { ok: true });
    expect(ws.sent.at(-1)).toEqual({ type: 'input.tool_result', call_id: 'tc_1', result: { ok: true } });
    await provider.disconnect();
    expect(ws.closed).toBe(true);
  });

  it('encodes OpenAI Realtime session.update, image item, function_call_output, and cancel', async () => {
    let ws!: FakeWebSocket;
    const onToolCall = vi.fn();
    const provider = new OpenAiRealtimeLiveControlProvider({
      createWebSocket: (url) => {
        ws = new FakeWebSocket(url);
        return ws as unknown as WebSocket;
      },
    });
    await provider.connect({
      config: baseConfig('openai-realtime', 'wss://api.openai.com/v1/realtime'),
      visionSource: dummyVision,
      executor: dummyExecutor,
      tools: buildLiveControlToolSchemas(),
      events: { onToolCall },
    });

    expect(ws.url).toContain('model=test-model');
    expect(ws.sent[0]?.type).toBe('session.update');

    ws.emit('message', {
      data: JSON.stringify({
        type: 'response.function_call_arguments.done',
        call_id: 'fc_1',
        name: 'switch_view',
        arguments: JSON.stringify({ mode: 'wall_grid' }),
      }),
    });
    expect(onToolCall).toHaveBeenCalledWith({ id: 'fc_1', name: 'switch_view', args: { mode: 'wall_grid' } });

    await provider.sendToolResult('fc_1', { ok: true });
    expect(ws.sent.some((m) => m.type === 'conversation.item.create')).toBe(true);
    expect(ws.sent.some((m) => m.type === 'response.create')).toBe(true);

    await provider.interrupt();
    expect(ws.sent.at(-1)).toEqual({ type: 'response.cancel' });
  });

  it('encodes Gemini Live setup, realtimeInput, toolCall -> toolResponse, and interrupt', async () => {
    let ws!: FakeWebSocket;
    const onToolCall = vi.fn();
    const onAudioChunk = vi.fn();
    const onStateChange = vi.fn();
    const provider = new GeminiLiveControlProvider({
      createWebSocket: (url) => {
        ws = new FakeWebSocket(url);
        return ws as unknown as WebSocket;
      },
    });
    await provider.connect({
      config: baseConfig('gemini-live', 'wss://example.com/live'),
      apiKey: 'secret-key',
      visionSource: dummyVision,
      executor: dummyExecutor,
      tools: buildLiveControlToolSchemas(),
      events: { onToolCall, onAudioChunk, onStateChange },
    });

    expect(ws.url).toContain('key=secret-key');
    expect(ws.sent[0]).toHaveProperty('setup');

    ws.emit('message', {
      data: JSON.stringify({
        serverContent: {
          interrupted: true,
          modelTurn: {
            parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'DDDD' } }],
          },
        },
        toolCall: {
          functionCalls: [{ id: 'g1', name: 'list_machines', args: {} }],
        },
      }),
    });
    expect(onAudioChunk).toHaveBeenCalledWith('DDDD', 24000);
    expect(onToolCall).toHaveBeenCalledWith({ id: 'g1', name: 'list_machines', args: {} });
    expect(onStateChange).toHaveBeenCalledWith('connected', 'interrupted');

    await provider.sendToolResult('g1', { ok: true });
    expect(ws.sent.at(-1)).toEqual({
      toolResponse: {
        functionResponses: [{ id: 'g1', name: 'list_machines', response: { result: { ok: true } } }],
      },
    });
  });
});
