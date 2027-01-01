/**
 * OpenAI Realtime GA WebSocket adapter for Live Control.
 *
 * - Authenticates via browser WebSocket subprotocol (`openai-insecure-api-key.<key>`)
 *   without the deprecated `openai-beta.realtime-v1` header.
 * - Uses current GA `session.update` format (`session.type: "realtime"`,
 *   `audio.input.format`, `audio.output.format`, `audio.output.voice`) and waits
 *   for `session.updated` before resolving `connect()` (rejecting on `error` or close).
 * - Requires an API key when connecting to `api.openai.com`.
 * - Handles both GA (`response.output_audio.delta`, `response.output_audio_transcript.*`)
 *   and legacy beta events, plus `input_audio_buffer.speech_started` barge-in.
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
import { prepareToolResultPayload } from './tool-result-format.js';

export interface OpenAiRealtimeProviderOptions {
  createWebSocket?: (url: string, protocols?: string | string[]) => WebSocket;
}

export const DEFAULT_OPENAI_REALTIME_MODEL = 'gpt-realtime';

const DEFAULT_INSTRUCTIONS = [
  'You are a concise realtime voice assistant controlling one or more computers.',
  'Use list_machines and switch_view before clicking coordinates.',
  'Never click coordinates while viewing wall_grid.',
  'Stop immediately on user interruption or human takeover.',
].join(' ');

function normalizeEndpoint(endpointUrl: string, model: string): { url: string; hostname: string } {
  const parsed = new URL(endpointUrl);
  if (parsed.protocol === 'http:') parsed.protocol = 'ws:';
  else if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
  if (!parsed.searchParams.has('model')) {
    parsed.searchParams.set('model', model.trim() || DEFAULT_OPENAI_REALTIME_MODEL);
  }
  return { url: parsed.toString(), hostname: parsed.hostname.toLowerCase() };
}

function buildSubprotocols(apiKey?: string): string[] {
  const protocols = ['realtime'];
  if (apiKey && apiKey.trim()) {
    protocols.push(`openai-insecure-api-key.${apiKey.trim()}`);
  }
  return protocols;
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

function extractResponseId(msg: Record<string, unknown>): string | null {
  if (typeof msg.response_id === 'string' && msg.response_id) return msg.response_id;
  const resp = msg.response;
  if (resp && typeof resp === 'object' && !Array.isArray(resp)) {
    const id = (resp as Record<string, unknown>).id;
    if (typeof id === 'string' && id) return id;
  }
  return null;
}

const MAX_SUPPRESSED_RESPONSE_IDS = 32;

export class OpenAiRealtimeLiveControlProvider implements LiveControlProvider {
  readonly id = 'openai-realtime';
  readonly providerType = 'openai-realtime' as const;

  private readonly createWebSocket: (url: string, protocols?: string | string[]) => WebSocket;
  private ws: WebSocket | null = null;
  private events: LiveControlProviderEvents | undefined;
  private executor: LiveControlExecutor | null = null;
  private connected = false;
  private sessionReady = false;
  private suppressUntilNewResponse = false;
  private currentResponseId: string | null = null;
  private suppressedResponseIds = new Set<string>();
  private toolEpoch = 0;
  private readyResolver: (() => void) | null = null;
  private readyRejecter: ((err: Error) => void) | null = null;

  constructor(options: OpenAiRealtimeProviderOptions = {}) {
    this.createWebSocket = options.createWebSocket ?? ((url, protocols) => (
      protocols ? new WebSocket(url, protocols) : new WebSocket(url)
    ));
  }

  private sendJson(payload: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(payload));
  }

  private resolveReady(): void {
    if (this.sessionReady) return;
    this.sessionReady = true;
    this.events?.onStateChange?.('connected');
    const resolve = this.readyResolver;
    this.readyResolver = null;
    this.readyRejecter = null;
    resolve?.();
  }

  private rejectReady(err: Error): void {
    this.sessionReady = false;
    const reject = this.readyRejecter;
    this.readyResolver = null;
    this.readyRejecter = null;
    this.events?.onStateChange?.('error', err.message);
    reject?.(err);
  }

  private handleMessage(data: unknown): void {
    const msg = parseJsonSafe(data);
    if (!msg) return;
    const type = typeof msg.type === 'string' ? msg.type : '';
    const responseId = extractResponseId(msg);

    if (type === 'session.updated') {
      this.resolveReady();
      return;
    }

    if (type === 'response.created') {
      if (responseId && this.suppressedResponseIds.has(responseId)) {
        return;
      }
      this.suppressUntilNewResponse = false;
      this.currentResponseId = responseId;
      return;
    }

    if (type === 'response.done' || type === 'response.cancelled') {
      if (responseId && this.suppressedResponseIds.has(responseId)) {
        this.suppressedResponseIds.delete(responseId);
      }
      if (this.currentResponseId === responseId) {
        this.currentResponseId = null;
      }
      this.suppressUntilNewResponse = false;
      return;
    }

    if (type === 'input_audio_buffer.speech_started') {
      this.suppressUntilNewResponse = false;
      this.currentResponseId = null;
      this.events?.onStateChange?.('connected', 'interrupted');
      return;
    }

    const isSuppressed = this.suppressUntilNewResponse
      || (responseId !== null && this.suppressedResponseIds.has(responseId));

    if (
      (type === 'response.audio.delta' || type === 'response.output_audio.delta')
      && typeof msg.delta === 'string'
      && msg.delta.length > 0
    ) {
      if (isSuppressed) return;
      if (responseId) this.currentResponseId = responseId;
      this.events?.onAudioChunk?.(msg.delta, 24_000);
      return;
    }

    if (
      (type === 'response.audio_transcript.delta' || type === 'response.output_audio_transcript.delta')
      && typeof msg.delta === 'string'
    ) {
      if (isSuppressed) return;
      if (responseId) this.currentResponseId = responseId;
      this.events?.onTranscript?.('assistant', msg.delta, false);
      return;
    }

    if (
      (type === 'response.audio_transcript.done' || type === 'response.output_audio_transcript.done')
      && typeof msg.transcript === 'string'
    ) {
      if (isSuppressed) return;
      if (responseId) this.currentResponseId = responseId;
      this.events?.onTranscript?.('assistant', msg.transcript, true);
      return;
    }

    if (type === 'conversation.item.input_audio_transcription.completed' && typeof msg.transcript === 'string') {
      this.events?.onTranscript?.('user', msg.transcript, true);
      return;
    }

    if (type === 'response.function_call_arguments.done') {
      if (isSuppressed) return;
      const callId = typeof msg.call_id === 'string' ? msg.call_id : `fc_${Date.now()}`;
      const name = typeof msg.name === 'string' ? msg.name : '';
      const args = typeof msg.arguments === 'string'
        ? (parseJsonSafe(msg.arguments) ?? {})
        : (msg.arguments && typeof msg.arguments === 'object' ? (msg.arguments as Record<string, unknown>) : {});
      if (!name) return;
      if (this.events?.onToolCall) {
        this.events.onToolCall({ id: callId, name, args });
      } else if (this.executor) {
        const callEpoch = this.toolEpoch;
        void this.executor.executeTool(name as never, args)
          .then((result) => {
            if (callEpoch !== this.toolEpoch) return;
            return this.sendToolResult(callId, result);
          })
          .catch((err) => {
            if (callEpoch !== this.toolEpoch) return;
            return this.sendToolResult(callId, { ok: false, error: err instanceof Error ? err.message : 'tool_error' });
          });
      }
      return;
    }

    if (type === 'error') {
      const errObj = msg.error && typeof msg.error === 'object' ? (msg.error as Record<string, unknown>) : null;
      const errMsg = typeof errObj?.message === 'string' ? errObj.message : 'openai_realtime_error';
      const err = new Error(errMsg);
      this.events?.onError?.(err);
      if (this.readyRejecter) {
        this.rejectReady(err);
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
    systemPromptOverride?: string;
    initialContextSummary?: string;
    inputModeOverride?: 'audio' | 'multimodal';
  }): Promise<void> {
    this.events = opts.events;
    this.executor = opts.executor;
    this.sessionReady = false;
    this.suppressUntilNewResponse = false;
    this.currentResponseId = null;
    this.suppressedResponseIds.clear();
    this.toolEpoch += 1;
    this.events?.onStateChange?.('connecting');

    const { url, hostname } = normalizeEndpoint(opts.config.endpointUrl, opts.config.model);
    if (hostname === 'api.openai.com' && !opts.apiKey?.trim()) {
      const err = new Error('api_key_required_for_endpoint');
      this.events?.onStateChange?.('error', err.message);
      throw err;
    }

    const protocols = buildSubprotocols(opts.apiKey);
    await new Promise<void>((resolve, reject) => {
      const ws = this.createWebSocket(url, protocols);
      this.ws = ws;
      this.readyResolver = resolve;
      this.readyRejecter = reject;

      ws.addEventListener('open', () => {
        if (this.ws !== ws) return;
        this.connected = true;
        // GA Realtime session.update format.
        const baseInstructions = opts.systemPromptOverride?.trim() || DEFAULT_INSTRUCTIONS;
        const seedSummary = opts.initialContextSummary?.trim() || '';
        const instructions = seedSummary ? `${baseInstructions}\n\n${seedSummary}` : baseInstructions;
        this.sendJson({
          type: 'session.update',
          session: {
            type: 'realtime',
            instructions,
            audio: {
              input: {
                format: { type: 'audio/pcm', rate: 24_000 },
                ...(opts.systemPromptOverride || opts.inputModeOverride
                  ? { transcription: { model: 'gpt-4o-mini-transcribe' } }
                  : {}),
              },
              output: {
                format: { type: 'audio/pcm', rate: 24_000 },
                ...(opts.config.voice ? { voice: opts.config.voice } : {}),
              },
            },
            tools: opts.tools.map((tool) => ({
              type: 'function',
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
            })),
            tool_choice: 'auto',
          },
        });
      });

      ws.addEventListener('message', (event) => {
        if (this.ws !== ws) return;
        this.handleMessage((event as MessageEvent).data);
      });

      ws.addEventListener('error', () => {
        if (this.ws !== ws) return;
        const err = new Error('live_control_ws_error');
        this.events?.onError?.(err);
        if (this.readyRejecter) {
          this.rejectReady(err);
        }
      });

      ws.addEventListener('close', () => {
        if (this.ws !== ws) return;
        const wasConnected = this.connected;
        this.connected = false;
        this.sessionReady = false;
        this.ws = null;
        if (this.readyRejecter) {
          this.rejectReady(new Error('live_control_ws_closed_before_ready'));
          return;
        }
        if (wasConnected) {
          this.events?.onStateChange?.('disconnected');
        }
      });
    });
  }

  async sendAudioChunk(pcmBase64: string, _sampleRate: number): Promise<void> {
    if (!this.sessionReady) return;
    this.sendJson({
      type: 'input_audio_buffer.append',
      audio: pcmBase64,
    });
  }

  async sendVisionFrame(frame: LiveVisionFrame): Promise<void> {
    if (!this.sessionReady) return;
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
    if (!this.sessionReady) return;
    this.suppressUntilNewResponse = false;
    this.currentResponseId = null;
    const { serialized, extractedFrames } = prepareToolResultPayload(result);
    for (const frame of extractedFrames) {
      await this.sendVisionFrame(frame);
    }
    this.sendJson({
      type: 'conversation.item.create',
      item: {
        type: 'function_call_output',
        call_id: callId,
        output: serialized,
      },
    });
    this.sendJson({ type: 'response.create' });
  }

  async sendText(text: string): Promise<void> {
    if (!this.sessionReady) return;
    this.suppressUntilNewResponse = false;
    this.currentResponseId = null;
    this.sendJson({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text }],
      },
    });
  }

  async sendSpokenEvent(text: string): Promise<void> {
    if (!this.sessionReady) return;
    await this.sendText(text);
    this.sendJson({ type: 'response.create' });
  }

  async interrupt(): Promise<void> {
    this.toolEpoch += 1;
    if (!this.sessionReady) return;
    this.suppressUntilNewResponse = true;
    if (this.currentResponseId) {
      if (this.suppressedResponseIds.size >= MAX_SUPPRESSED_RESPONSE_IDS) {
        const oldest = this.suppressedResponseIds.values().next().value;
        if (oldest !== undefined) this.suppressedResponseIds.delete(oldest);
      }
      this.suppressedResponseIds.add(this.currentResponseId);
      this.currentResponseId = null;
    }
    this.sendJson({ type: 'response.cancel' });
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.sessionReady = false;
    this.suppressUntilNewResponse = false;
    this.currentResponseId = null;
    this.suppressedResponseIds.clear();
    this.toolEpoch += 1;
    if (this.readyRejecter) {
      const rej = this.readyRejecter;
      this.readyResolver = null;
      this.readyRejecter = null;
      rej(new Error('live_control_disconnected'));
    }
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
