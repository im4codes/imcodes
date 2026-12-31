/**
 * MiniCPM-o 5.5 realtime full-duplex WS adapter (`/v1/realtime`).
 *
 * Matches the real deployed `llama-omni-server` / `gateway.py` wire contract:
 * - Subprotocol: `map.realtime`
 * - Handshake: `{ type: "session.init", payload: { mode: "full_duplex", input_mode, fc_duplex: true, generate_audio: true, system: { segments: [{ kind: "text", text }], tools: [{ type: "function", function: { name, description, parameters } }] } } }`
 * - Ready gate: resolves `connect()` only after `session.created` arrives.
 * - Single audio-unit clock with bounded 2s audio buffer: `sendVisionFrame()`
 *   ONLY updates the latest frame snapshot (never pads a separate 1s audio unit).
 *   When no camera/screen frame has arrived yet in `omni` mode, emits a 1x1
 *   black JPEG placeholder so units never backlog indefinitely or replay stale speech.
 * - Tool results: `{ type: "input.tool_result", tool_call_id, content }`.
 * - Standalone events: `{ type: "input.standalone_event", event_id, content }`.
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
  createWebSocket?: (url: string, protocols?: string | string[]) => WebSocket;
}

const DEFAULT_SYSTEM_PROMPT = [
  'You are a concise, helpful realtime voice assistant controlling one or more computers.',
  'Always call list_machines or switch_view before claiming machine status or clicking coordinates.',
  'Never guess coordinates in wall_grid view; switch to single view first.',
  'Stop immediately when interrupted or when a human takes over a machine.',
].join(' ');

const UNIT_AUDIO_SAMPLES = 16_000; // 1.0s unit @ 16kHz float32le
const MAX_BUFFERED_AUDIO_SAMPLES = UNIT_AUDIO_SAMPLES * 2; // Bounded 2s cap — drop oldest
const UNIT_TICK_MS = 1_000;
const MAX_FRAME_AGE_MS = 4_000; // Stale frames revert to valid black placeholder JPEG

// Valid 16x16 black JPEG placeholder (631 bytes, verified decodable by Pillow & ffmpeg).
const PLACEHOLDER_BLACK_JPEG_BASE64 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAAQABADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDz+iiigD//2Q==';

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

function base64ToFloat32(base64: string): Float32Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  const len = Math.floor(bytes.byteLength / 4);
  const view = new DataView(bytes.buffer, bytes.byteOffset, len * 4);
  const out = new Float32Array(len);
  for (let i = 0; i < len; i += 1) out[i] = view.getFloat32(i * 4, true);
  return out;
}

function float32ToBase64(samples: Float32Array): string {
  const copy = new Float32Array(samples.length);
  copy.set(samples);
  const bytes = new Uint8Array(copy.buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export class MiniCpmOLiveControlProvider implements LiveControlProvider {
  readonly id = 'minicpm-o';
  readonly providerType = 'minicpm-o' as const;

  private readonly createWebSocket: (url: string, protocols?: string | string[]) => WebSocket;
  private ws: WebSocket | null = null;
  private events: LiveControlProviderEvents | undefined;
  private executor: LiveControlExecutor | null = null;
  private connected = false;
  private sessionReady = false;
  private activeTools = new Map<string, { name: string; args: string }>();
  private unitSeq = 0;
  private eventSeq = 0;
  private bufferedAudio: Float32Array[] = [];
  private bufferedAudioLen = 0;
  private latestFrameBase64: string | null = null;
  private latestFrameTargetId: string | null = null;
  private latestFrameAt: number | null = null;
  private inputMode: 'omni' | 'audio' = 'omni';
  private unitTimer: ReturnType<typeof setInterval> | null = null;
  private initResolver: (() => void) | null = null;
  private initRejecter: ((err: Error) => void) | null = null;
  private initSent = false;

  constructor(options: MiniCpmOProviderOptions = {}) {
    this.createWebSocket = options.createWebSocket ?? ((url, protocols) => (
      protocols ? new WebSocket(url, protocols) : new WebSocket(url)
    ));
  }

  private sendJson(payload: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(payload));
  }

  private stopUnitClock(): void {
    if (this.unitTimer !== null) {
      clearInterval(this.unitTimer);
      this.unitTimer = null;
    }
  }

  private startUnitClock(): void {
    this.stopUnitClock();
    this.unitTimer = setInterval(() => {
      if (!this.sessionReady || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      this.emitNextUnit();
    }, UNIT_TICK_MS);
  }

  private dropOldestExcessAudio(): void {
    while (this.bufferedAudioLen > MAX_BUFFERED_AUDIO_SAMPLES && this.bufferedAudio.length > 0) {
      const excess = this.bufferedAudioLen - MAX_BUFFERED_AUDIO_SAMPLES;
      const head = this.bufferedAudio[0]!;
      if (head.length <= excess) {
        this.bufferedAudioLen -= head.length;
        this.bufferedAudio.shift();
      } else {
        this.bufferedAudio[0] = head.subarray(excess);
        this.bufferedAudioLen -= excess;
      }
    }
  }

  /** Emit exactly one 1.0s audio (+ latest frame or placeholder) unit on the single clock. */
  private emitNextUnit(): void {
    if (!this.sessionReady || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const audio = new Float32Array(UNIT_AUDIO_SAMPLES);
    if (this.bufferedAudioLen > 0) {
      let offset = 0;
      while (this.bufferedAudio.length > 0 && offset < UNIT_AUDIO_SAMPLES) {
        const chunk = this.bufferedAudio[0]!;
        const needed = UNIT_AUDIO_SAMPLES - offset;
        if (chunk.length <= needed) {
          audio.set(chunk, offset);
          offset += chunk.length;
          this.bufferedAudioLen -= chunk.length;
          this.bufferedAudio.shift();
        } else {
          audio.set(chunk.subarray(0, needed), offset);
          this.bufferedAudio[0] = chunk.subarray(needed);
          this.bufferedAudioLen -= needed;
          offset += needed;
        }
      }
    }

    const inputId = `u${this.unitSeq}`;
    this.unitSeq += 1;
    const input: Record<string, unknown> = {
      input_id: inputId,
      audio: float32ToBase64(audio),
    };
    if (this.inputMode === 'omni') {
      const fresh = this.latestFrameBase64 !== null
        && this.latestFrameAt !== null
        && (Date.now() - this.latestFrameAt) <= MAX_FRAME_AGE_MS;
      if (!fresh) {
        this.invalidateVisionFrame();
      }
      input.video_frames = [fresh ? this.latestFrameBase64! : PLACEHOLDER_BLACK_JPEG_BASE64];
    }
    this.sendJson({ type: 'input.append', input });
  }

  /** Immediately drop cached video frame on view/target switch, rebind, carousel, or share end. */
  invalidateVisionFrame(): void {
    this.latestFrameBase64 = null;
    this.latestFrameTargetId = null;
    this.latestFrameAt = null;
  }

  private emitResolvedToolCall(callId: string, name: string, rawArgs: unknown): void {
    if (!name) return;
    let args: Record<string, unknown> = {};
    if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
      args = rawArgs as Record<string, unknown>;
    } else if (typeof rawArgs === 'string' && rawArgs.trim()) {
      args = parseJsonSafe(rawArgs) ?? {};
    }
    if (this.events?.onToolCall) {
      this.events.onToolCall({ id: callId, name, args });
    } else if (this.executor) {
      void this.executor.executeTool(name as never, args)
        .then((result) => this.sendToolResult(callId, result))
        .catch((err) => this.sendToolResult(callId, { ok: false, error: err instanceof Error ? err.message : 'tool_error' }));
    }
  }

  private handleMessage(data: unknown): void {
    const msg = parseJsonSafe(data);
    if (!msg) return;
    const type = typeof msg.type === 'string' ? msg.type : '';

    if (type === 'session.created') {
      this.sessionReady = true;
      this.startUnitClock();
      this.events?.onStateChange?.('connected');
      const resolve = this.initResolver;
      this.initResolver = null;
      this.initRejecter = null;
      resolve?.();
      return;
    }

    if (type === 'session.closed') {
      const reason = typeof msg.reason === 'string' ? msg.reason : 'session_closed';
      this.sessionReady = false;
      this.connected = false;
      this.stopUnitClock();
      this.invalidateVisionFrame();
      if (this.initRejecter) {
        const reject = this.initRejecter;
        this.initResolver = null;
        this.initRejecter = null;
        this.events?.onStateChange?.('error', reason);
        reject(new Error(reason));
      } else {
        this.events?.onStateChange?.('disconnected', reason);
      }
      return;
    }

    if (type === 'response.spoken.delta') {
      const delta = typeof msg.delta === 'string'
        ? msg.delta
        : (typeof msg.text === 'string' ? msg.text : '');
      if (delta.length > 0) this.events?.onTranscript?.('assistant', delta, false);
      const audio = typeof msg.audio_base64 === 'string'
        ? msg.audio_base64
        : (typeof msg.audio === 'string' ? msg.audio : '');
      if (audio.length > 0) {
        const sampleRate = typeof msg.sample_rate === 'number' && msg.sample_rate > 0 ? msg.sample_rate : 24_000;
        this.events?.onAudioChunk?.(audio, sampleRate);
      }
      return;
    }

    if (type === 'response.spoken.delta.audio') {
      const audio = typeof msg.audio_base64 === 'string'
        ? msg.audio_base64
        : (typeof msg.audio === 'string' ? msg.audio : '');
      if (audio.length > 0) {
        const sampleRate = typeof msg.sample_rate === 'number' && msg.sample_rate > 0 ? msg.sample_rate : 24_000;
        this.events?.onAudioChunk?.(audio, sampleRate);
      }
      return;
    }

    if (type === 'response.output.delta') {
      const kind = typeof msg.kind === 'string' ? msg.kind : '';
      if (kind === 'text') {
        const text = typeof msg.delta === 'string' ? msg.delta : (typeof msg.text === 'string' ? msg.text : '');
        if (text.length > 0) this.events?.onTranscript?.('assistant', text, false);
      } else if (kind === 'audio') {
        const audio = typeof msg.audio_base64 === 'string' ? msg.audio_base64 : (typeof msg.delta === 'string' ? msg.delta : '');
        if (audio.length > 0) {
          const sampleRate = typeof msg.sample_rate === 'number' && msg.sample_rate > 0 ? msg.sample_rate : 24_000;
          this.events?.onAudioChunk?.(audio, sampleRate);
        }
      }
      return;
    }

    if (type === 'response.spoken.done' || type === 'response.unit.committed' || type === 'response.done') {
      const text = typeof msg.text === 'string' ? msg.text : '';
      if (type === 'response.spoken.done' || text) {
        this.events?.onTranscript?.('assistant', text, true);
      }
      return;
    }

    if (type === 'input.transcript' && typeof msg.text === 'string') {
      this.events?.onTranscript?.('user', msg.text, msg.final !== false);
      return;
    }

    if (type === 'response.tool_call.begin') {
      const callId = String(msg.tool_call_id ?? msg.call_id ?? msg.id ?? `tc_${Date.now()}`);
      this.activeTools.set(callId, {
        name: typeof msg.name === 'string' ? msg.name : '',
        args: '',
      });
      return;
    }

    if (type === 'response.tool_call.delta') {
      const callId = String(msg.tool_call_id ?? msg.call_id ?? msg.id ?? '');
      const existing = this.activeTools.get(callId);
      if (existing) existing.args += String(msg.delta ?? msg.arguments ?? '');
      return;
    }

    if (
      type === 'response.tool_call.done'
      || type === 'response.tool_call.end'
      || type === 'response.function_call_arguments.done'
    ) {
      const callObj = msg.call && typeof msg.call === 'object' && !Array.isArray(msg.call)
        ? (msg.call as Record<string, unknown>)
        : msg;
      const callId = String(
        callObj.tool_call_id ?? msg.tool_call_id ?? callObj.call_id ?? msg.call_id ?? callObj.id ?? msg.id ?? `tc_${Date.now()}`,
      );
      const accumulated = this.activeTools.get(callId);
      this.activeTools.delete(callId);
      const name = typeof callObj.name === 'string' && callObj.name
        ? callObj.name
        : (accumulated?.name ?? '');
      const rawArgs = callObj.arguments !== undefined
        ? callObj.arguments
        : (accumulated?.args ?? {});
      this.emitResolvedToolCall(callId, name, rawArgs);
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
      const err = new Error(errMsg);
      this.events?.onError?.(err);
      if (this.initRejecter) {
        const reject = this.initRejecter;
        this.initResolver = null;
        this.initRejecter = null;
        this.stopUnitClock();
        this.events?.onStateChange?.('error', errMsg);
        reject(err);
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
    this.sessionReady = false;
    this.initSent = false;
    this.stopUnitClock();
    this.bufferedAudio = [];
    this.bufferedAudioLen = 0;
    this.invalidateVisionFrame();
    this.activeTools.clear();
    this.inputMode = opts.config.extraConfig?.inputMode === 'audio' ? 'audio' : 'omni';
    this.events?.onStateChange?.('connecting');

    const url = normalizeRealtimeWsUrl(opts.config.endpointUrl);
    await new Promise<void>((resolve, reject) => {
      const ws = this.createWebSocket(url, ['map.realtime']);
      this.ws = ws;
      this.initResolver = resolve;
      this.initRejecter = reject;

      ws.addEventListener('open', () => {
        if (this.initSent || this.ws !== ws) return;
        this.initSent = true;
        this.connected = true;
        const payload: Record<string, unknown> = {
          mode: 'full_duplex',
          input_mode: this.inputMode,
          fc_duplex: true,
          generate_audio: true,
          system: {
            segments: [{ kind: 'text', text: DEFAULT_SYSTEM_PROMPT }],
            tools: opts.tools.map((tool) => ({
              type: 'function',
              function: {
                name: tool.name,
                description: tool.description,
                parameters: tool.parameters,
              },
            })),
          },
          ...(opts.config.voice ? { voice: opts.config.voice } : {}),
          ...(opts.config.speed ? { speed: opts.config.speed } : {}),
          ...(opts.apiKey ? { api_key: opts.apiKey } : {}),
        };
        this.sendJson({ type: 'session.init', payload });
      });

      ws.addEventListener('message', (event) => {
        if (this.ws !== ws) return;
        this.handleMessage((event as MessageEvent).data);
      });

      ws.addEventListener('error', () => {
        if (this.ws !== ws) return;
        const err = new Error('live_control_ws_error');
        this.events?.onError?.(err);
        if (this.initRejecter) {
          const rej = this.initRejecter;
          this.initResolver = null;
          this.initRejecter = null;
          this.stopUnitClock();
          this.events?.onStateChange?.('error', err.message);
          rej(err);
        }
      });

      ws.addEventListener('close', () => {
        if (this.ws !== ws) return;
        const wasConnected = this.connected;
        this.connected = false;
        this.sessionReady = false;
        this.stopUnitClock();
        this.invalidateVisionFrame();
        this.ws = null;
        if (this.initRejecter) {
          const rej = this.initRejecter;
          this.initResolver = null;
          this.initRejecter = null;
          const err = new Error('live_control_ws_closed_before_ready');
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

  async sendAudioChunk(pcmBase64: string, _sampleRate: number): Promise<void> {
    if (!this.sessionReady || !pcmBase64) return;
    try {
      const samples = base64ToFloat32(pcmBase64);
      if (samples.length > 0) {
        this.bufferedAudio.push(samples);
        this.bufferedAudioLen += samples.length;
        this.dropOldestExcessAudio();
      }
    } catch {
      return;
    }
  }

  async sendVisionFrame(frame: LiveVisionFrame): Promise<void> {
    if (!this.sessionReady || !frame.dataBase64) return;
    // Only cache the latest frame; the single audio-unit clock sends audio + latest frame together.
    if (this.latestFrameTargetId !== null && this.latestFrameTargetId !== frame.targetId) {
      this.invalidateVisionFrame();
    }
    this.latestFrameBase64 = frame.dataBase64;
    this.latestFrameTargetId = frame.targetId;
    this.latestFrameAt = Date.now();
  }

  async sendToolResult(callId: string, result: unknown): Promise<void> {
    this.sendJson({
      type: 'input.tool_result',
      tool_call_id: callId,
      content: typeof result === 'string' ? result : JSON.stringify(result),
    });
  }

  async sendText(text: string): Promise<void> {
    this.eventSeq += 1;
    this.sendJson({
      type: 'input.standalone_event',
      event_id: `ev_${this.eventSeq}`,
      content: text,
    });
  }

  async interrupt(): Promise<void> {
    this.sendJson({ type: 'response.interrupt' });
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.sessionReady = false;
    this.stopUnitClock();
    this.bufferedAudio = [];
    this.bufferedAudioLen = 0;
    this.invalidateVisionFrame();
    this.activeTools.clear();
    if (this.initRejecter) {
      const rej = this.initRejecter;
      this.initResolver = null;
      this.initRejecter = null;
      rej(new Error('live_control_disconnected'));
    }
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
