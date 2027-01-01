/**
 * Gemini Multimodal Live WebSocket adapter for Live Control.
 *
 * - Normalizes model resource name (`models/<id>`) using a current supported
 *   native-audio default (`gemini-2.5-flash-native-audio-preview-12-2025`).
 * - Sanitizes JSON Schema parameters (`const`, `oneOf`, `not`, `additionalProperties`)
 *   while PRESERVING every property of `operate_fleet` (root `oneOf` dropped,
 *   nested `targets` `oneOf` converted to `anyOf` + `enum`).
 * - Resolves `connect()` only after `setupComplete` arrives; blocks media streaming
 *   before setup completes.
 * - Handles string, `Blob` (`text()` / `arrayBuffer()` / `FileReader`), and
 *   `ArrayBuffer` / typed-array WS frames strictly in order.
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

export interface GeminiLiveProviderOptions {
  createWebSocket?: (url: string) => WebSocket;
}

export const DEFAULT_GEMINI_LIVE_MODEL = 'gemini-2.5-flash-native-audio-preview-12-2025';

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

function normalizeModelResourceName(model: string): string {
  const trimmed = model.trim() || DEFAULT_GEMINI_LIVE_MODEL;
  return trimmed.startsWith('models/') ? trimmed : `models/${trimmed}`;
}

/**
 * Convert a JSON Schema object into the Gemini FunctionDeclaration subset
 * without dropping `properties` when a root schema carries `oneOf`.
 */
function sanitizeGeminiSchema(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { type: 'object', properties: {} };
  }
  const src = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  if (typeof src.description === 'string') out.description = src.description;
  if (src.const !== undefined) {
    out.type = typeof src.const === 'string' ? 'string' : typeof src.const;
    out.enum = [src.const];
    return out;
  }

  // Always preserve `properties` / `required` / `items` even when `oneOf` exists (e.g. operate_fleet root).
  if (typeof src.type === 'string') out.type = src.type;
  if (Array.isArray(src.enum)) out.enum = [...src.enum];
  if (typeof src.minimum === 'number') out.minimum = src.minimum;
  if (typeof src.maximum === 'number') out.maximum = src.maximum;
  if (Array.isArray(src.required)) out.required = [...src.required];
  if (src.items && typeof src.items === 'object') {
    out.items = sanitizeGeminiSchema(src.items);
  }
  if (src.properties && typeof src.properties === 'object' && !Array.isArray(src.properties)) {
    const props: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(src.properties as Record<string, unknown>)) {
      props[k] = sanitizeGeminiSchema(v);
    }
    out.properties = props;
  }

  // Convert nested `oneOf` (without sibling properties, e.g. `targets`) to `anyOf`.
  if (!out.properties && Array.isArray(src.oneOf) && src.oneOf.length > 0) {
    out.anyOf = src.oneOf.map((branch) => sanitizeGeminiSchema(branch));
  }

  if (!out.type && out.properties) out.type = 'object';
  return out;
}

async function decodeWsPayloadText(data: unknown): Promise<string | null> {
  if (typeof data === 'string') return data;
  if (data && typeof data === 'object') {
    if (typeof (data as { text?: unknown }).text === 'function') {
      return (data as Blob).text();
    }
    if (typeof (data as { arrayBuffer?: unknown }).arrayBuffer === 'function') {
      const buf = await (data as Blob).arrayBuffer();
      return new TextDecoder().decode(new Uint8Array(buf));
    }
    if (typeof FileReader !== 'undefined' && typeof Blob !== 'undefined' && data instanceof Blob) {
      return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
        reader.onerror = () => reject(reader.error ?? new Error('blob_read_failed'));
        reader.readAsText(data);
      });
    }
    if (data instanceof ArrayBuffer || Object.prototype.toString.call(data) === '[object ArrayBuffer]') {
      return new TextDecoder().decode(new Uint8Array(data as ArrayBuffer));
    }
    if (ArrayBuffer.isView(data)) {
      return new TextDecoder().decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    }
  }
  return null;
}

function parseJsonSafe(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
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
  private setupReady = false;
  private suppressCurrentTurn = false;
  private toolEpoch = 0;
  private pendingCallNames = new Map<string, string>();
  private sawOutputTranscriptionThisTurn = false;
  private hasOpenUserTranscription = false;
  private hasOpenAssistantTranscription = false;
  private messageQueue: Promise<void> = Promise.resolve();
  private setupResolver: (() => void) | null = null;
  private setupRejecter: ((err: Error) => void) | null = null;

  constructor(options: GeminiLiveProviderOptions = {}) {
    this.createWebSocket = options.createWebSocket ?? ((url) => new WebSocket(url));
  }

  private sendJson(payload: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(payload));
  }

  private handleParsedMessage(msg: Record<string, unknown>): void {
    if ('setupComplete' in msg) {
      this.setupReady = true;
      this.events?.onStateChange?.('connected');
      const resolve = this.setupResolver;
      this.setupResolver = null;
      this.setupRejecter = null;
      resolve?.();
      return;
    }

    if (msg.error && typeof msg.error === 'object') {
      const errObj = msg.error as Record<string, unknown>;
      const errMsg = typeof errObj.message === 'string' ? errObj.message : 'gemini_live_error';
      const err = new Error(errMsg);
      this.events?.onError?.(err);
      if (this.setupRejecter) {
        const reject = this.setupRejecter;
        this.setupResolver = null;
        this.setupRejecter = null;
        this.events?.onStateChange?.('error', errMsg);
        reject(err);
      }
      return;
    }

    const serverContent = msg.serverContent && typeof msg.serverContent === 'object'
      ? (msg.serverContent as Record<string, unknown>)
      : null;
    if (serverContent) {
      const inputTx = serverContent.inputTranscription && typeof serverContent.inputTranscription === 'object'
        ? (serverContent.inputTranscription as Record<string, unknown>)
        : null;
      if (inputTx && typeof inputTx.text === 'string' && inputTx.text.length > 0) {
        this.hasOpenUserTranscription = true;
        this.events?.onTranscript?.('user', inputTx.text, inputTx.finished === true);
        if (inputTx.finished === true) this.hasOpenUserTranscription = false;
      }

      if (!this.suppressCurrentTurn) {
        const outputTx = serverContent.outputTranscription && typeof serverContent.outputTranscription === 'object'
          ? (serverContent.outputTranscription as Record<string, unknown>)
          : null;
        if (outputTx && typeof outputTx.text === 'string' && outputTx.text.length > 0) {
          if (this.hasOpenUserTranscription) {
            this.hasOpenUserTranscription = false;
            this.events?.onTranscript?.('user', '', true);
          }
          this.sawOutputTranscriptionThisTurn = true;
          this.hasOpenAssistantTranscription = outputTx.finished !== true;
          this.events?.onTranscript?.('assistant', outputTx.text, outputTx.finished === true);
        }

        const modelTurn = serverContent.modelTurn && typeof serverContent.modelTurn === 'object'
          ? (serverContent.modelTurn as Record<string, unknown>)
          : null;
        const parts = Array.isArray(modelTurn?.parts) ? modelTurn.parts : [];
        for (const rawPart of parts) {
          if (!rawPart || typeof rawPart !== 'object') continue;
          const part = rawPart as Record<string, unknown>;
          if (typeof part.text === 'string' && part.text.length > 0 && !this.sawOutputTranscriptionThisTurn) {
            if (this.hasOpenUserTranscription) {
              this.hasOpenUserTranscription = false;
              this.events?.onTranscript?.('user', '', true);
            }
            this.hasOpenAssistantTranscription = true;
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
            if (this.hasOpenUserTranscription) {
              this.hasOpenUserTranscription = false;
              this.events?.onTranscript?.('user', '', true);
            }
            const rateMatch = inlineData.mimeType.match(/rate=(\d+)/);
            const rate = rateMatch ? Number(rateMatch[1]) : 24_000;
            this.events?.onAudioChunk?.(inlineData.data, rate > 0 ? rate : 24_000);
          }
        }
      }
      if (serverContent.interrupted === true) {
        this.suppressCurrentTurn = false;
        this.sawOutputTranscriptionThisTurn = false;
        this.hasOpenAssistantTranscription = false;
        this.events?.onStateChange?.('connected', 'interrupted');
      }
      if (serverContent.turnComplete === true) {
        const wasSuppressed = this.suppressCurrentTurn;
        const shouldFinalizeAssistant = !wasSuppressed && (this.hasOpenAssistantTranscription || this.sawOutputTranscriptionThisTurn);
        this.suppressCurrentTurn = false;
        this.sawOutputTranscriptionThisTurn = false;
        this.hasOpenAssistantTranscription = false;
        if (this.hasOpenUserTranscription) {
          this.hasOpenUserTranscription = false;
          this.events?.onTranscript?.('user', '', true);
        }
        if (shouldFinalizeAssistant) {
          this.events?.onTranscript?.('assistant', '', true);
        }
      }
    }

    if (this.suppressCurrentTurn) {
      return;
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
        const callEpoch = this.toolEpoch;
        void this.executor.executeTool(name as never, args)
          .then((result) => {
            if (callEpoch !== this.toolEpoch) return;
            return this.sendToolResult(id, result);
          })
          .catch((err) => {
            if (callEpoch !== this.toolEpoch) return;
            return this.sendToolResult(id, { ok: false, error: err instanceof Error ? err.message : 'tool_error' });
          });
      }
    }
  }

  private enqueueIncoming(ws: WebSocket, raw: unknown): void {
    this.messageQueue = this.messageQueue
      .then(async () => {
        if (this.ws !== ws) return;
        const text = await decodeWsPayloadText(raw);
        if (this.ws !== ws) return;
        const msg = parseJsonSafe(text);
        if (msg) this.handleParsedMessage(msg);
      })
      .catch(() => {});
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
    this.setupReady = false;
    this.suppressCurrentTurn = false;
    this.sawOutputTranscriptionThisTurn = false;
    this.hasOpenUserTranscription = false;
    this.hasOpenAssistantTranscription = false;
    this.toolEpoch += 1;
    this.pendingCallNames.clear();
    this.messageQueue = Promise.resolve();
    this.events?.onStateChange?.('connecting');

    const url = normalizeEndpoint(opts.config.endpointUrl, opts.apiKey);
    await new Promise<void>((resolve, reject) => {
      const ws = this.createWebSocket(url);
      this.ws = ws;
      this.setupResolver = resolve;
      this.setupRejecter = reject;

      ws.addEventListener('open', () => {
        if (this.ws !== ws) return;
        this.connected = true;
        const baseInstruction = opts.systemPromptOverride?.trim() || DEFAULT_SYSTEM_INSTRUCTION;
        const seedSummary = opts.initialContextSummary?.trim() || '';
        const instructionText = seedSummary ? `${baseInstruction}\n\n${seedSummary}` : baseInstruction;
        this.sendJson({
          setup: {
            model: normalizeModelResourceName(opts.config.model),
            systemInstruction: {
              parts: [{ text: instructionText }],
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
            ...(opts.systemPromptOverride || opts.inputModeOverride
              ? {
                  inputAudioTranscription: {},
                  outputAudioTranscription: {},
                }
              : {}),
            tools: [{
              functionDeclarations: opts.tools.map((tool) => ({
                name: tool.name,
                description: tool.description,
                parameters: sanitizeGeminiSchema(tool.parameters),
              })),
            }],
          },
        });
      });

      ws.addEventListener('message', (event) => {
        if (this.ws !== ws) return;
        this.enqueueIncoming(ws, (event as MessageEvent).data);
      });

      ws.addEventListener('error', () => {
        if (this.ws !== ws) return;
        const err = new Error('live_control_ws_error');
        this.events?.onError?.(err);
        if (this.setupRejecter) {
          const rej = this.setupRejecter;
          this.setupResolver = null;
          this.setupRejecter = null;
          this.events?.onStateChange?.('error', err.message);
          rej(err);
        }
      });

      ws.addEventListener('close', () => {
        if (this.ws !== ws) return;
        const wasConnected = this.connected;
        this.connected = false;
        this.setupReady = false;
        this.ws = null;
        if (this.setupRejecter) {
          const rej = this.setupRejecter;
          this.setupResolver = null;
          this.setupRejecter = null;
          const err = new Error('live_control_ws_closed_before_setup');
          this.events?.onStateChange?.('error', err.message);
          rej(err);
          return;
        }
        if (wasConnected) {
          this.events?.onStateChange?.('disconnected');
        }
      });
    });
  }

  async sendAudioChunk(pcmBase64: string, sampleRate: number): Promise<void> {
    if (!this.setupReady) return;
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
    if (!this.setupReady) return;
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
    if (!this.setupReady) return;
    this.suppressCurrentTurn = false;
    const name = this.pendingCallNames.get(callId);
    this.pendingCallNames.delete(callId);
    const { sanitized, extractedFrames } = prepareToolResultPayload(result);
    for (const frame of extractedFrames) {
      await this.sendVisionFrame(frame);
    }
    this.sendJson({
      toolResponse: {
        functionResponses: [{
          id: callId,
          ...(name ? { name } : {}),
          response: { result: sanitized },
        }],
      },
    });
  }

  async sendText(text: string): Promise<void> {
    if (!this.setupReady) return;
    this.suppressCurrentTurn = false;
    this.sendJson({
      clientContent: {
        turns: [{ role: 'user', parts: [{ text }] }],
        turnComplete: true,
      },
    });
  }

  async interrupt(): Promise<void> {
    this.toolEpoch += 1;
    if (!this.setupReady) return;
    this.pendingCallNames.clear();
    this.suppressCurrentTurn = true;
    this.sendJson({
      clientContent: {
        turns: [],
        turnComplete: true,
      },
    });
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.setupReady = false;
    this.suppressCurrentTurn = false;
    this.sawOutputTranscriptionThisTurn = false;
    this.hasOpenUserTranscription = false;
    this.hasOpenAssistantTranscription = false;
    this.toolEpoch += 1;
    this.pendingCallNames.clear();
    if (this.setupRejecter) {
      const rej = this.setupRejecter;
      this.setupResolver = null;
      this.setupRejecter = null;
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
