/**
 * Gemini Multimodal Live WebSocket adapter for Live Control.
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

export interface GeminiLiveProviderOptions {
  createWebSocket?: (url: string) => WebSocket;
}

const DEFAULT_SYSTEM_INSTRUCTION = [
  'You are a concise realtime voice assistant controlling one or more computers.',
  'Use list_machines and switch_view before clicking coordinates.',
  'Never click coordinates while viewing wall_grid.',
  'Stop immediately on user interruption or human takeover.',
].join(' ');

function normalizeEndpoint(endpointUrl: string, apiKey?: string): string {
  const parsed = new URL(endpointUrl);
  if (parsed.protocol === 'http:') parsed.protocol = 'ws:';
  else if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
  if (apiKey && !parsed.searchParams.has('key')) {
    parsed.searchParams.set('key', apiKey);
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

export class GeminiLiveControlProvider implements LiveControlProvider {
  readonly id = 'gemini-live';
  readonly providerType = 'gemini-live' as const;

  private readonly createWebSocket: (url: string) => WebSocket;
  private ws: WebSocket | null = null;
  private events: LiveControlProviderEvents | undefined;
  private executor: LiveControlExecutor | null = null;
  private connected = false;
  private pendingCallNames = new Map<string, string>();

  constructor(options: GeminiLiveProviderOptions = {}) {
    this.createWebSocket = options.createWebSocket ?? ((url) => new WebSocket(url));
  }

  private sendJson(payload: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(payload));
  }

  private handleMessage(data: unknown): void {
    const msg = parseJsonSafe(data);
    if (!msg) return;

    const serverContent = msg.serverContent && typeof msg.serverContent === 'object'
      ? (msg.serverContent as Record<string, unknown>)
      : null;
    if (serverContent) {
      const modelTurn = serverContent.modelTurn && typeof serverContent.modelTurn === 'object'
        ? (serverContent.modelTurn as Record<string, unknown>)
        : null;
      const parts = Array.isArray(modelTurn?.parts) ? modelTurn.parts : [];
      for (const rawPart of parts) {
        if (!rawPart || typeof rawPart !== 'object') continue;
        const part = rawPart as Record<string, unknown>;
        if (typeof part.text === 'string' && part.text.length > 0) {
          this.events?.onTranscript?.('assistant', part.text, false);
        }
        const inlineData = part.inlineData && typeof part.inlineData === 'object'
          ? (part.inlineData as Record<string, unknown>)
          : null;
        if (
          inlineData
          && typeof inlineData.data === 'string'
          && typeof inlineData.mimeType === 'string'
          && inlineData.mimeType.startsWith('audio/')
        ) {
          const rateMatch = inlineData.mimeType.match(/rate=(\d+)/);
          const rate = rateMatch ? Number(rateMatch[1]) : 24_000;
          this.events?.onAudioChunk?.(inlineData.data, rate > 0 ? rate : 24_000);
        }
      }
      if (serverContent.interrupted === true) {
        this.events?.onStateChange?.('connected', 'interrupted');
      }
      if (serverContent.turnComplete === true) {
        this.events?.onTranscript?.('assistant', '', true);
      }
    }

    const toolCall = msg.toolCall && typeof msg.toolCall === 'object'
      ? (msg.toolCall as Record<string, unknown>)
      : null;
    const functionCalls = Array.isArray(toolCall?.functionCalls) ? toolCall.functionCalls : [];
    for (const rawCall of functionCalls) {
      if (!rawCall || typeof rawCall !== 'object') continue;
      const call = rawCall as Record<string, unknown>;
      const name = typeof call.name === 'string' ? call.name : '';
      if (!name) continue;
      const id = typeof call.id === 'string' ? call.id : `gl_${Date.now()}`;
      this.pendingCallNames.set(id, name);
      const args = call.args && typeof call.args === 'object' && !Array.isArray(call.args)
        ? (call.args as Record<string, unknown>)
        : {};
      if (this.events?.onToolCall) {
        this.events.onToolCall({ id, name, args });
      } else if (this.executor) {
        void this.executor.executeTool(name as never, args)
          .then((result) => this.sendToolResult(id, result))
          .catch((err) => this.sendToolResult(id, { ok: false, error: err instanceof Error ? err.message : 'tool_error' }));
      }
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

    const url = normalizeEndpoint(opts.config.endpointUrl, opts.apiKey);
    await new Promise<void>((resolve, reject) => {
      const ws = this.createWebSocket(url);
      this.ws = ws;
      let settled = false;

      ws.addEventListener('open', () => {
        if (settled) return;
        settled = true;
        this.connected = true;
        this.sendJson({
          setup: {
            model: opts.config.model,
            systemInstruction: {
              parts: [{ text: DEFAULT_SYSTEM_INSTRUCTION }],
            },
            generationConfig: {
              responseModalities: ['AUDIO'],
              ...(opts.config.voice ? {
                speechConfig: {
                  voiceConfig: {
                    prebuiltVoiceConfig: { voiceName: opts.config.voice },
                  },
                },
              } : {}),
            },
            tools: [{
              functionDeclarations: opts.tools.map((tool) => ({
                name: tool.name,
                description: tool.description,
                parameters: tool.parameters,
              })),
            }],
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

  async sendAudioChunk(pcmBase64: string, sampleRate: number): Promise<void> {
    this.sendJson({
      realtimeInput: {
        mediaChunks: [{
          mimeType: `audio/pcm;rate=${sampleRate}`,
          data: pcmBase64,
        }],
      },
    });
  }

  async sendVisionFrame(frame: LiveVisionFrame): Promise<void> {
    this.sendJson({
      realtimeInput: {
        mediaChunks: [{
          mimeType: frame.mimeType,
          data: frame.dataBase64,
        }],
      },
    });
  }

  async sendToolResult(callId: string, result: unknown): Promise<void> {
    const name = this.pendingCallNames.get(callId);
    this.pendingCallNames.delete(callId);
    this.sendJson({
      toolResponse: {
        functionResponses: [{
          id: callId,
          ...(name ? { name } : {}),
          response: { result },
        }],
      },
    });
  }

  async sendText(text: string): Promise<void> {
    this.sendJson({
      clientContent: {
        turns: [{ role: 'user', parts: [{ text }] }],
        turnComplete: true,
      },
    });
  }

  async interrupt(): Promise<void> {
    this.sendJson({
      clientContent: {
        turns: [],
        turnComplete: true,
      },
    });
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.pendingCallNames.clear();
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
