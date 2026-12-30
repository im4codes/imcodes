/**
 * OpenAI Realtime / compatible WebSocket adapter for Live Control.
 */
import type {
  LiveControlExecutor,
  LiveControlProvider,
  LiveControlProviderConfig,
  LiveControlProviderEvents,
  LiveControlToolSchema,
  LiveVisionFrame,
  LiveVisionSource,
} from '@shared/live-control.js';

export interface OpenAiRealtimeProviderOptions {
  createWebSocket?: (url: string) => WebSocket;
}

const DEFAULT_INSTRUCTIONS = [
  'You are a concise realtime voice assistant controlling one or more computers.',
  'Use list_machines and switch_view before clicking coordinates.',
  'Never click coordinates while viewing wall_grid.',
  'Stop immediately on user interruption or human takeover.',
].join(' ');

function normalizeEndpoint(endpointUrl: string, model: string): string {
  const parsed = new URL(endpointUrl);
  if (parsed.protocol === 'http:') parsed.protocol = 'ws:';
  else if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
  if (!parsed.searchParams.has('model') && model) {
    parsed.searchParams.set('model', model);
  }
  return parsed.toString();
}

function parseJsonSafe(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export class OpenAiRealtimeLiveControlProvider implements LiveControlProvider {
  readonly id = 'openai-realtime';
  readonly providerType = 'openai-realtime' as const;

  private readonly createWebSocket: (url: string) => WebSocket;
  private ws: WebSocket | null = null;
  private events: LiveControlProviderEvents | undefined;
  private executor: LiveControlExecutor | null = null;
  private connected = false;

  constructor(options: OpenAiRealtimeProviderOptions = {}) {
    this.createWebSocket = options.createWebSocket ?? ((url) => new WebSocket(url));
  }

  private sendJson(payload: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(payload));
  }

  private handleMessage(data: unknown): void {
    const msg = parseJsonSafe(data);
    if (!msg) return;
    const type = typeof msg.type === 'string' ? msg.type : '';

    if (type === 'response.audio.delta' && typeof msg.delta === 'string' && msg.delta.length > 0) {
      this.events?.onAudioChunk?.(msg.delta, 24_000);
      return;
    }

    if (type === 'response.audio_transcript.delta' && typeof msg.delta === 'string') {
      this.events?.onTranscript?.('assistant', msg.delta, false);
      return;
    }

    if (type === 'response.audio_transcript.done' && typeof msg.transcript === 'string') {
      this.events?.onTranscript?.('assistant', msg.transcript, true);
      return;
    }

    if (type === 'conversation.item.input_audio_transcription.completed' && typeof msg.transcript === 'string') {
      this.events?.onTranscript?.('user', msg.transcript, true);
      return;
    }

    if (type === 'response.function_call_arguments.done') {
      const callId = typeof msg.call_id === 'string' ? msg.call_id : `fc_${Date.now()}`;
      const name = typeof msg.name === 'string' ? msg.name : '';
      const args = typeof msg.arguments === 'string'
        ? (parseJsonSafe(msg.arguments) ?? {})
        : (msg.arguments && typeof msg.arguments === 'object' ? (msg.arguments as Record<string, unknown>) : {});
      if (!name) return;
      if (this.events?.onToolCall) {
        this.events.onToolCall({ id: callId, name, args });
      } else if (this.executor) {
        void this.executor.executeTool(name as never, args)
          .then((result) => this.sendToolResult(callId, result))
          .catch((err) => this.sendToolResult(callId, { ok: false, error: err instanceof Error ? err.message : 'tool_error' }));
      }
      return;
    }

    if (type === 'error') {
      const errObj = msg.error && typeof msg.error === 'object' ? (msg.error as Record<string, unknown>) : null;
      const errMsg = typeof errObj?.message === 'string' ? errObj.message : 'openai_realtime_error';
      this.events?.onError?.(new Error(errMsg));
    }
  }

  async connect(opts: {
    config: LiveControlProviderConfig;
    apiKey?: string;
    visionSource: LiveVisionSource;
    executor: LiveControlExecutor;
    tools: LiveControlToolSchema[];
    events?: LiveControlProviderEvents;
  }): Promise<void> {
    this.events = opts.events;
    this.executor = opts.executor;
    this.events?.onStateChange?.('connecting');

    const url = normalizeEndpoint(opts.config.endpointUrl, opts.config.model);
    await new Promise<void>((resolve, reject) => {
      const ws = this.createWebSocket(url);
      this.ws = ws;
      let settled = false;

      ws.addEventListener('open', () => {
        if (settled) return;
        settled = true;
        this.connected = true;
        this.sendJson({
          type: 'session.update',
          session: {
            modalities: ['text', 'audio'],
            instructions: DEFAULT_INSTRUCTIONS,
            input_audio_format: 'pcm16',
            output_audio_format: 'pcm16',
            ...(opts.config.voice ? { voice: opts.config.voice } : {}),
            tools: opts.tools.map((tool) => ({
              type: 'function',
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
            })),
            tool_choice: 'auto',
          },
        });
        this.events?.onStateChange?.('connected');
        resolve();
      });

      ws.addEventListener('message', (event) => {
        this.handleMessage((event as MessageEvent).data);
      });

      ws.addEventListener('error', () => {
        const err = new Error('live_control_ws_error');
        this.events?.onError?.(err);
        if (!settled) {
          settled = true;
          this.events?.onStateChange?.('error', err.message);
          reject(err);
        }
      });

      ws.addEventListener('close', () => {
        const wasConnected = this.connected;
        this.connected = false;
        this.ws = null;
        if (!settled) {
          settled = true;
          const err = new Error('live_control_ws_closed_before_open');
          this.events?.onStateChange?.('error', err.message);
          reject(err);
          return;
        }
        if (wasConnected) {
          this.events?.onStateChange?.('disconnected');
        }
      });
    });
  }

  async sendAudioChunk(pcmBase64: string, _sampleRate: number): Promise<void> {
    this.sendJson({
      type: 'input_audio_buffer.append',
      audio: pcmBase64,
    });
  }

  async sendVisionFrame(frame: LiveVisionFrame): Promise<void> {
    this.sendJson({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_image',
            image_url: `data:${frame.mimeType};base64,${frame.dataBase64}`,
          },
        ],
      },
    });
  }

  async sendToolResult(callId: string, result: unknown): Promise<void> {
    this.sendJson({
      type: 'conversation.item.create',
      item: {
        type: 'function_call_output',
        call_id: callId,
        output: JSON.stringify(result),
      },
    });
    this.sendJson({ type: 'response.create' });
  }

  async sendText(text: string): Promise<void> {
    this.sendJson({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text }],
      },
    });
  }

  async interrupt(): Promise<void> {
    this.sendJson({ type: 'response.cancel' });
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.close();
      } catch {
        // Ignore.
      }
    }
    this.events?.onStateChange?.('disconnected');
  }
}
