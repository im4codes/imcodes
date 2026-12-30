/**
 * MiniCPM-o 5.5 realtime full-duplex WS adapter (`/v1/realtime`).
 *
 * Protocol isolation: upstream WS field literals specific to this model family
 * live strictly inside this adapter file and never leak into generic modules.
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

export interface MiniCpmOProviderOptions {
  createWebSocket?: (url: string) => WebSocket;
}

const DEFAULT_SYSTEM_PROMPT = [
  'You are a concise, helpful realtime voice assistant controlling one or more computers.',
  'Always call list_machines or switch_view before claiming machine status or clicking coordinates.',
  'Never guess coordinates in wall_grid view; switch to single view first.',
  'Stop immediately when interrupted or when a human takes over a machine.',
].join(' ');

function normalizeRealtimeWsUrl(endpointUrl: string): string {
  const parsed = new URL(endpointUrl);
  if (parsed.protocol === 'http:') parsed.protocol = 'ws:';
  else if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
  if (!parsed.pathname || parsed.pathname === '/') {
    parsed.pathname = '/v1/realtime';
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

export class MiniCpmOLiveControlProvider implements LiveControlProvider {
  readonly id = 'minicpm-o';
  readonly providerType = 'minicpm-o' as const;

  private readonly createWebSocket: (url: string) => WebSocket;
  private ws: WebSocket | null = null;
  private events: LiveControlProviderEvents | undefined;
  private executor: LiveControlExecutor | null = null;
  private connected = false;

  constructor(options: MiniCpmOProviderOptions = {}) {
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

    if (type === 'response.spoken.delta') {
      if (typeof msg.text === 'string' && msg.text.length > 0) {
        this.events?.onTranscript?.('assistant', msg.text, false);
      }
      if (typeof msg.audio === 'string' && msg.audio.length > 0) {
        const sampleRate = typeof msg.sample_rate === 'number' && msg.sample_rate > 0 ? msg.sample_rate : 24_000;
        this.events?.onAudioChunk?.(msg.audio, sampleRate);
      }
      return;
    }

    if (type === 'response.spoken.done') {
      const text = typeof msg.text === 'string' ? msg.text : '';
      this.events?.onTranscript?.('assistant', text, true);
      return;
    }

    if (type === 'input.transcript' && typeof msg.text === 'string') {
      this.events?.onTranscript?.('user', msg.text, msg.final !== false);
      return;
    }

    if (type === 'response.tool_call.end' || type === 'response.tool_call.done') {
      const callId = typeof msg.call_id === 'string'
        ? msg.call_id
        : (typeof msg.id === 'string' ? msg.id : `tc_${Date.now()}`);
      const name = typeof msg.name === 'string' ? msg.name : '';
      let args: Record<string, unknown> = {};
      if (msg.arguments && typeof msg.arguments === 'object' && !Array.isArray(msg.arguments)) {
        args = msg.arguments as Record<string, unknown>;
      } else if (typeof msg.arguments === 'string') {
        args = parseJsonSafe(msg.arguments) ?? {};
      }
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

    if (type === 'response.interrupted') {
      this.events?.onStateChange?.('connected', 'interrupted');
      return;
    }

    if (type === 'error') {
      const errMsg = typeof msg.message === 'string'
        ? msg.message
        : (typeof msg.error === 'string' ? msg.error : 'minicpm_o_error');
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

    const url = normalizeRealtimeWsUrl(opts.config.endpointUrl);
    await new Promise<void>((resolve, reject) => {
      const ws = this.createWebSocket(url);
      this.ws = ws;
      let settled = false;

      ws.addEventListener('open', () => {
        if (settled) return;
        settled = true;
        this.connected = true;
        const initPayload: Record<string, unknown> = {
          type: 'session.init',
          model: opts.config.model,
          fc_duplex: true,
          input_mode: 'omni',
          system: {
            segments: [{ type: 'text', text: DEFAULT_SYSTEM_PROMPT }],
            tools: opts.tools.map((tool) => ({
              type: 'function',
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
            })),
          },
          ...(opts.config.voice ? { voice: opts.config.voice } : {}),
          ...(opts.config.speed ? { speed: opts.config.speed } : {}),
          ...(opts.apiKey ? { api_key: opts.apiKey } : {}),
        };
        this.sendJson(initPayload);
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

  async sendAudioChunk(pcmBase64: string, sampleRate: number): Promise<void> {
    this.sendJson({
      type: 'input.append',
      audio: pcmBase64,
      sample_rate: sampleRate,
    });
  }

  async sendVisionFrame(frame: LiveVisionFrame): Promise<void> {
    this.sendJson({
      type: 'input.append',
      image: frame.dataBase64,
      mime_type: frame.mimeType,
      target_id: frame.targetId,
    });
  }

  async sendToolResult(callId: string, result: unknown): Promise<void> {
    this.sendJson({
      type: 'input.tool_result',
      call_id: callId,
      result,
    });
  }

  async sendText(text: string): Promise<void> {
    this.sendJson({
      type: 'input.standalone_event',
      event: 'context_note',
      data: { text },
    });
  }

  async interrupt(): Promise<void> {
    this.sendJson({ type: 'response.interrupt' });
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.close();
      } catch {
        // Ignore close errors.
      }
    }
    this.events?.onStateChange?.('disconnected');
  }
}
