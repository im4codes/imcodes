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
  LiveControlSessionMetrics,
  LiveControlToolSchema,
  LiveVisionFrame,
  LiveVisionSource,
} from '@shared/live-control.js';
import { prepareToolResultPayload } from './tool-result-format.js';
import {
  AssistantTranscriptStreamSanitizer,
  sanitizeAssistantTranscriptText,
} from './transcript-sanitizer.js';

export interface MiniCpmOProviderOptions {
  createWebSocket?: (url: string, protocols?: string | string[]) => WebSocket;
}

interface MiniCpmOConnectOptions {
  config: LiveControlProviderConfig;
  apiKey?: string;
  visionSource: LiveVisionSource;
  executor: LiveControlExecutor;
  tools: LiveControlToolSchema[];
  events?: LiveControlProviderEvents;
  getContextSummary?: () => string;
  createWebSocket?: (url: string, protocols?: string | string[]) => WebSocket;
  takeover?: boolean;
  inputModeOverride?: 'audio' | 'multimodal';
  systemPromptOverride?: string;
  initialContextSummary?: string;
}

const DEFAULT_SYSTEM_PROMPT = [
  'You are a concise, helpful realtime voice assistant controlling one or more computers.',
  'Always reply concisely in the same language the user speaks (natural Chinese for Chinese, natural English for English).',
  'Act immediately while giving brief narration, and never read raw internal IDs, hashes, or canonical session names aloud.',
  'When the user asks you to watch or narrate live screen or video changes, describe what you see changing concisely in real time without clicking or switching windows unless asked to operate.',
  'Always call list_machines or switch_view before claiming machine status or clicking coordinates.',
  'Never guess coordinates in wall_grid view; switch to single view first.',
  'Stop immediately when interrupted or when a human takes over a machine.',
].join(' ');

const INTERRUPT_SILENCE_DIRECTIVE =
  'The user interrupted/stopped the previous response. Remain silent and wait for the user\'s next instruction without resuming prior speech or actions.';

const UNIT_AUDIO_SAMPLES = 16_000; // 1.0s unit @ 16kHz float32le
const MAX_BUFFERED_AUDIO_SAMPLES = UNIT_AUDIO_SAMPLES * 2; // Bounded 2s cap — drop oldest
const UNIT_TICK_MS = 1_000;
const MAX_FRAME_AGE_MS = 4_000; // Stale frames revert to valid black placeholder JPEG
const DEFAULT_ROLL_KV_THRESHOLD = 5_500;
const DEFAULT_ROLL_UNIT_THRESHOLD = 130;
const DEFAULT_MAX_ROLLING_RETRIES = 8;
const DEFAULT_ROLLING_BACKOFF_MS = 500;
const DEFAULT_ROLLING_RELEASE_DELAY_MS = 250;
const MAX_ROLLING_BACKOFF_MS = 10_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_SPEAKING_STUCK_TIMEOUT_MS = 8_000;
const DEFAULT_LIVENESS_TIMEOUT_MS = 25_000;

const NON_RECOVERABLE_CLOSE_REASONS = new Set([
  'unauthorized',
  'forbidden',
  'invalid_api_key',
  'invalid_request',
  'invalid_ticket',
  'invalid_mode',
  'unsupported_mode',
  'protocol_error',
  'input_mode_error',
  'client_closed',
  'provider_busy',
  'host_upgrade_required',
  'user_interrupted',
  'user_closed',
  'client_close',
  'manual_disconnect',
  'auth_failed',
]);

function isNonRecoverableCloseReason(reason: string): boolean {
  const normalized = reason.trim().toLowerCase();
  if (!normalized) return false;
  if (NON_RECOVERABLE_CLOSE_REASONS.has(normalized)) return true;
  return (
    normalized.startsWith('auth_')
    || normalized.startsWith('protocol_')
    || normalized.includes('input_mode')
    || normalized.includes('unauthorized')
    || normalized.includes('forbidden')
    || normalized.includes('invalid_api_key')
    || normalized.includes('invalid_mode')
    || normalized.includes('unsupported_mode')
    || normalized.includes('provider_busy')
    || normalized.includes('host_upgrade_required')
  );
}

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

function extractStepsText(steps: unknown, allowedKinds: ReadonlySet<string>): string {
  if (!Array.isArray(steps)) return '';
  let out = '';
  for (const item of steps) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const kind = typeof rec.kind === 'string' ? rec.kind : '';
    if (kind && !allowedKinds.has(kind)) continue;
    if (typeof rec.text === 'string' && rec.text.length > 0) {
      out += rec.text;
    } else if (typeof rec.delta === 'string' && rec.delta.length > 0) {
      out += rec.delta;
    }
  }
  return out;
}

const SPOKEN_STEP_KINDS = new Set(['text']);
const TOOL_STEP_KINDS = new Set(['text', 'arguments', 'function_call']);

function formatErrorValue(err: unknown, fallbackMessage?: unknown): string {
  if (typeof err === 'object' && err !== null && !Array.isArray(err)) {
    const rec = err as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof rec.code === 'string' && rec.code.trim()) parts.push(rec.code.trim());
    if (typeof rec.type === 'string' && rec.type.trim() && rec.type.trim() !== rec.code) {
      parts.push(rec.type.trim());
    }
    if (typeof rec.message === 'string' && rec.message.trim()) parts.push(rec.message.trim());
    if (parts.length > 0) return parts.join(': ');
  }
  if (typeof fallbackMessage === 'string' && fallbackMessage.trim()) return fallbackMessage.trim();
  if (typeof err === 'string' && err.trim()) return err.trim();
  return 'minicpm_o_error';
}

function readPositiveNumber(extra: Record<string, unknown> | null | undefined, key: string, fallback: number): number {
  const val = extra?.[key];
  return typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : fallback;
}

function readNonNegativeNumber(extra: Record<string, unknown> | null | undefined, key: string, fallback: number): number {
  const val = extra?.[key];
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : fallback;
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

  private readonly defaultCreateWebSocket: (url: string, protocols?: string | string[]) => WebSocket;
  private createWebSocket: (url: string, protocols?: string | string[]) => WebSocket;
  private readonly transcriptSanitizer = new AssistantTranscriptStreamSanitizer();
  private ws: WebSocket | null = null;
  private wsGeneration = 0;
  private connectOpts: MiniCpmOConnectOptions | null = null;
  private events: LiveControlProviderEvents | undefined;
  private executor: LiveControlExecutor | null = null;
  private connected = false;
  private sessionReady = false;
  private manuallyDisconnected = false;
  private assistantSpeaking = false;
  // Tracks whether spoken text or audio was received since the last listen/interrupt boundary,
  // so native listen barge-in still cuts off queued audio arriving around turn_eos while idle
  // listen heartbeats remain silent no-ops.
  private spokenOrAudioActive = false;
  private rollingInFlight = false;
  private rollingReason: 'threshold' | 'context_full' | 'retry' | 'interrupt' | 'mode_switch' | 'unexpected_close' | 'liveness_timeout' | null = null;
  private rollingSeq = 0;
  private pendingInterruptDirective = false;
  private rollingRetryCount = 0;
  private rollingReconnectCount = 0;
  private rollingRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingRollingRun: (() => void) | null = null;
  private rollKvThreshold = DEFAULT_ROLL_KV_THRESHOLD;
  private rollUnitThreshold = DEFAULT_ROLL_UNIT_THRESHOLD;
  private maxRollingRetries = DEFAULT_MAX_ROLLING_RETRIES;
  private rollingBackoffMs = DEFAULT_ROLLING_BACKOFF_MS;
  private rollingReleaseDelayMs = DEFAULT_ROLLING_RELEASE_DELAY_MS;
  private rollHandshakeTimeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS;
  private speakingStuckTimeoutMs = DEFAULT_SPEAKING_STUCK_TIMEOUT_MS;
  private livenessTimeoutMs = DEFAULT_LIVENESS_TIMEOUT_MS;
  private speakingStuckTimer: ReturnType<typeof setTimeout> | null = null;
  private livenessTimer: ReturnType<typeof setTimeout> | null = null;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private legMetricsReceived = 0;
  private lastKvCacheLength = 0;
  private lastWallClockMs: number | undefined;
  private lastGenerateMs: number | undefined;
  private activeTools = new Map<string, { name: string; args: string }>();
  private pendingToolResults = new Set<string>();
  private toolExecSeq = 0;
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
  private pendingConnectResolver: (() => void) | null = null;
  private pendingConnectRejecter: ((err: Error) => void) | null = null;
  private initSent = false;

  constructor(options: MiniCpmOProviderOptions = {}) {
    this.defaultCreateWebSocket = options.createWebSocket ?? ((url, protocols) => (
      protocols ? new WebSocket(url, protocols) : new WebSocket(url)
    ));
    this.createWebSocket = this.defaultCreateWebSocket;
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

  isReady(): boolean {
    return this.sessionReady && this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  private clearHandshakeTimer(): void {
    if (this.handshakeTimer !== null) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  private clearRollingTimer(): void {
    if (this.rollingRetryTimer !== null) {
      clearTimeout(this.rollingRetryTimer);
      this.rollingRetryTimer = null;
    }
    this.pendingRollingRun = null;
  }

  private clearSpeakingStuckTimer(): void {
    if (this.speakingStuckTimer !== null) {
      clearTimeout(this.speakingStuckTimer);
      this.speakingStuckTimer = null;
    }
  }

  private armSpeakingStuckTimer(): void {
    this.clearSpeakingStuckTimer();
    if (this.speakingStuckTimeoutMs <= 0 || this.manuallyDisconnected) return;
    this.speakingStuckTimer = setTimeout(() => {
      this.speakingStuckTimer = null;
      if (!this.assistantSpeaking || this.manuallyDisconnected) return;
      this.assistantSpeaking = false;
      this.spokenOrAudioActive = false;
      const tail = this.transcriptSanitizer.finish();
      if (tail.length > 0) {
        this.events?.onTranscript?.('assistant', tail, false);
      }
      this.events?.onTranscript?.('assistant', '', true);
      this.transcriptSanitizer.reset();
      this.events?.onStateChange?.('connected', 'interrupted');
      this.maybeTriggerRollingReconnect();
    }, this.speakingStuckTimeoutMs);
  }

  private clearLivenessTimer(): void {
    if (this.livenessTimer !== null) {
      clearTimeout(this.livenessTimer);
      this.livenessTimer = null;
    }
  }

  private armLivenessTimer(): void {
    this.clearLivenessTimer();
    if (!this.sessionReady || this.manuallyDisconnected || this.rollingInFlight || this.livenessTimeoutMs <= 0) {
      return;
    }
    this.livenessTimer = setTimeout(() => {
      this.livenessTimer = null;
      if (!this.sessionReady || this.manuallyDisconnected || this.rollingInFlight) return;
      this.scheduleRollingReconnect('liveness_timeout');
    }, this.livenessTimeoutMs);
  }

  private markAssistantSpeaking(): void {
    this.assistantSpeaking = true;
    this.spokenOrAudioActive = true;
    this.armSpeakingStuckTimer();
  }

  private clearAssistantSpeaking(): void {
    this.assistantSpeaking = false;
    this.clearSpeakingStuckTimer();
  }

  private finishRollingSuccess(myRollSeq: number): void {
    if (this.manuallyDisconnected || myRollSeq !== this.rollingSeq) return;
    this.rollingInFlight = false;
    this.rollingReason = null;
    this.rollingReconnectCount += 1;
    // Re-arm liveness watchdog now that rollingInFlight is false.
    this.armLivenessTimer();
    this.emitMetricsSnapshot();
    this.events?.onStateChange?.('connected', 'rolling_reconnected');
    const connectResolve = this.pendingConnectResolver;
    this.pendingConnectResolver = null;
    this.pendingConnectRejecter = null;
    connectResolve?.();
  }

  private abortRollingForFatalError(reason: string): void {
    this.rollingInFlight = false;
    this.rollingReason = null;
    this.rollingSeq += 1;
    this.pendingInterruptDirective = false;
    this.clearRollingTimer();
    this.clearHandshakeTimer();
    this.clearSpeakingStuckTimer();
    this.clearLivenessTimer();
    this.stopUnitClock();
    this.invalidateVisionFrame();
    this.activeTools.clear();
    this.pendingToolResults.clear();
    this.wsGeneration += 1;
    const oldWs = this.ws;
    this.ws = null;
    if (this.initRejecter) {
      const rej = this.initRejecter;
      this.initResolver = null;
      this.initRejecter = null;
      rej(new Error(reason));
    }
    if (this.pendingConnectRejecter) {
      const rej = this.pendingConnectRejecter;
      this.pendingConnectResolver = null;
      this.pendingConnectRejecter = null;
      rej(new Error(reason));
    }
    if (oldWs) {
      try {
        oldWs.close();
      } catch {
        // Ignore close errors.
      }
    }
    this.events?.onStateChange?.('error', reason);
  }

  private handleRollingFailure(myRollSeq: number, err: unknown): void {
    if (this.manuallyDisconnected || myRollSeq !== this.rollingSeq) return;
    const errMsg = err instanceof Error ? err.message : String(err ?? '');
    if (isNonRecoverableCloseReason(errMsg)) {
      this.abortRollingForFatalError(errMsg);
      return;
    }
    this.scheduleRollingReconnect('retry');
  }

  /** Resume backoff-waiting or dropped sockets immediately on foreground/online events. */
  onResume(): void {
    if (this.manuallyDisconnected || !this.connectOpts) return;
    if (this.rollingInFlight && this.rollingRetryTimer !== null) {
      const pendingRun = this.pendingRollingRun;
      this.clearRollingTimer();
      if (pendingRun) {
        pendingRun();
        return;
      }
      const myRollSeq = this.rollingSeq;
      if (myRollSeq === this.rollingSeq && !this.manuallyDisconnected && this.connectOpts) {
        // Release any lingering socket before opening a replacement connection.
        const oldWs = this.ws;
        this.wsGeneration += 1;
        this.ws = null;
        if (oldWs) {
          try {
            oldWs.close();
          } catch {
            // Ignore close errors.
          }
        }
        void this.openSocket(this.connectOpts, true)
          .then(() => this.finishRollingSuccess(myRollSeq))
          .catch((err) => this.handleRollingFailure(myRollSeq, err));
      }
      return;
    }
    if (!this.rollingInFlight && (!this.ws || this.ws.readyState !== WebSocket.OPEN)) {
      this.scheduleRollingReconnect('unexpected_close');
    }
  }

  private markLegProgress(): void {
    // Only reset retry budget on REAL server progress (metrics / committed unit / spoken output),
    // never purely on locally emitted empty unitSeq ticks.
    if (this.rollingRetryCount > 0 && this.legMetricsReceived >= 1) {
      this.rollingRetryCount = 0;
    }
  }

  private emitMetricsSnapshot(): void {
    const metrics: LiveControlSessionMetrics = {
      unitSeq: this.unitSeq,
      ...(this.lastKvCacheLength > 0 ? { kvCacheLength: this.lastKvCacheLength } : {}),
      ...(this.lastWallClockMs !== undefined ? { wallClockMs: this.lastWallClockMs } : {}),
      ...(this.lastGenerateMs !== undefined ? { generateMs: this.lastGenerateMs } : {}),
      reconnectCount: this.rollingReconnectCount,
      timestamp: Date.now(),
    };
    this.events?.onMetrics?.(metrics);
  }

  private shouldRollReconnect(): boolean {
    if (!this.sessionReady || this.manuallyDisconnected || this.rollingInFlight) return false;
    if (this.assistantSpeaking || this.activeTools.size > 0 || this.pendingToolResults.size > 0) return false;
    return this.lastKvCacheLength >= this.rollKvThreshold || this.unitSeq >= this.rollUnitThreshold;
  }

  private maybeTriggerRollingReconnect(): void {
    if (!this.shouldRollReconnect()) return;
    this.scheduleRollingReconnect('threshold');
  }

  private buildInitPayload(opts: MiniCpmOConnectOptions, isRolling: boolean): Record<string, unknown> {
    const basePrompt = opts.systemPromptOverride?.trim() || DEFAULT_SYSTEM_PROMPT;
    const segments: Array<{ kind: 'text'; text: string }> = [{ kind: 'text', text: basePrompt }];
    const seedSummary = opts.initialContextSummary?.trim() ?? '';
    if (seedSummary) {
      segments.push({ kind: 'text', text: seedSummary });
    }
    const contextSummary = isRolling ? (opts.getContextSummary?.().trim() ?? '') : '';
    if (contextSummary) {
      segments.push({ kind: 'text', text: contextSummary });
    }
    if (this.pendingInterruptDirective) {
      segments.push({ kind: 'text', text: INTERRUPT_SILENCE_DIRECTIVE });
    }
    return {
      mode: 'full_duplex',
      input_mode: this.inputMode,
      fc_duplex: true,
      generate_audio: true,
      system: {
        segments,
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
  }

  private async tryInPlaceUpstreamReset(opts: MiniCpmOConnectOptions): Promise<boolean> {
    const existingWs = this.ws as (WebSocket & { resetUpstream?: () => boolean }) | null;
    if (!existingWs || typeof existingWs.resetUpstream !== 'function' || existingWs.readyState !== WebSocket.OPEN) {
      return false;
    }
    if (!existingWs.resetUpstream()) {
      return false;
    }
    this.sessionReady = false;
    this.initSent = true;
    this.connected = true;
    this.assistantSpeaking = false;
    this.spokenOrAudioActive = false;
    this.transcriptSanitizer.reset();
    this.unitSeq = 0;
    this.legMetricsReceived = 0;
    this.lastKvCacheLength = 0;
    this.lastWallClockMs = undefined;
    this.lastGenerateMs = undefined;
    this.stopUnitClock();
    this.clearHandshakeTimer();
    this.bufferedAudio = [];
    this.bufferedAudioLen = 0;
    this.activeTools.clear();
    this.pendingToolResults.clear();

    const myGen = this.wsGeneration;
    await new Promise<void>((resolve, reject) => {
      this.initResolver = resolve;
      this.initRejecter = reject;
      this.handshakeTimer = setTimeout(() => {
        this.handshakeTimer = null;
        if (myGen !== this.wsGeneration || !this.initRejecter) return;
        const rej = this.initRejecter;
        this.initResolver = null;
        this.initRejecter = null;
        this.connected = false;
        this.sessionReady = false;
        this.stopUnitClock();
        this.ws = null;
        this.wsGeneration += 1;
        try {
          existingWs.close();
        } catch {
          // Ignore close errors.
        }
        rej(new Error('live_control_handshake_timeout'));
      }, this.rollHandshakeTimeoutMs);
      this.sendJson({ type: 'session.init', payload: this.buildInitPayload(opts, true) });
    });
    return true;
  }

  private scheduleRollingReconnect(reason: 'threshold' | 'context_full' | 'retry' | 'interrupt' | 'mode_switch' | 'unexpected_close' | 'liveness_timeout'): void {
    if (this.manuallyDisconnected || !this.connectOpts) return;

    const isInterrupt = reason === 'interrupt';
    const isFreshUserRoll = isInterrupt || reason === 'mode_switch';
    if (isFreshUserRoll) {
      // Do not charge a fresh user-initiated interrupt or mode switch against rollingRetryCount;
      // subsequent reconnect failures still increment and exhaust maxRollingRetries.
      this.rollingRetryCount = 0;
    } else if (this.rollingRetryCount >= this.maxRollingRetries) {
      this.rollingInFlight = false;
      this.rollingReason = null;
      this.rollingSeq += 1;
      this.pendingInterruptDirective = false;
      this.clearRollingTimer();
      this.clearHandshakeTimer();
      this.clearSpeakingStuckTimer();
      this.clearLivenessTimer();
      this.stopUnitClock();
      this.invalidateVisionFrame();
      this.activeTools.clear();
      this.pendingToolResults.clear();
      const oldWs = this.ws;
      this.ws = null;
      this.wsGeneration += 1;
      if (this.initRejecter) {
        const rej = this.initRejecter;
        this.initResolver = null;
        this.initRejecter = null;
        rej(new Error('rolling_reconnect_exhausted'));
      }
      if (this.pendingConnectRejecter) {
        const rej = this.pendingConnectRejecter;
        this.pendingConnectResolver = null;
        this.pendingConnectRejecter = null;
        rej(new Error('rolling_reconnect_exhausted'));
      }
      if (oldWs) {
        try {
          oldWs.close();
        } catch {
          // Ignore close errors.
        }
      }
      this.events?.onStateChange?.('disconnected', 'rolling_reconnect_exhausted');
      return;
    }

    // Preserve an initial connect() promise across an interrupt roll so callers never hang;
    // settle superseded rolling-attempt promises so rollingSeq drops their .catch().
    if (this.initRejecter) {
      if (!this.rollingInFlight && isInterrupt && this.initResolver) {
        this.pendingConnectResolver = this.initResolver;
        this.pendingConnectRejecter = this.initRejecter;
        this.initResolver = null;
        this.initRejecter = null;
      } else {
        const rej = this.initRejecter;
        this.initResolver = null;
        this.initRejecter = null;
        rej(new Error('live_control_roll_superseded'));
      }
    }

    this.rollingInFlight = true;
    this.rollingReason = reason;
    this.rollingSeq += 1;
    const myRollSeq = this.rollingSeq;
    this.sessionReady = false;
    this.connected = false;
    this.clearAssistantSpeaking();
    this.stopUnitClock();
    this.clearRollingTimer();
    this.clearHandshakeTimer();
    this.clearLivenessTimer();
    this.activeTools.clear();
    // Forced or threshold rollover abandons any stale in-flight replies from older generations.
    this.pendingToolResults.clear();
    let attemptIdx = 0;
    if (!isFreshUserRoll) {
      attemptIdx = this.rollingRetryCount;
      this.rollingRetryCount += 1;
    }

    // Notify hub/UI that a transparent reconnect is active (hub keeps session alive).
    this.events?.onStateChange?.('connecting', 'reconnecting');

    // Prefer in-place upstream reset on DataChannel-backed sockets (no ICE renegotiation).
    const canResetInPlace = reason !== 'retry'
      && this.ws !== null
      && this.ws.readyState === WebSocket.OPEN
      && typeof (this.ws as WebSocket & { resetUpstream?: () => boolean }).resetUpstream === 'function';

    // Bump generation before closing old WS so its close/error/message callbacks are ignored.
    const oldWs = this.ws;
    if (!canResetInPlace) {
      this.wsGeneration += 1;
      this.ws = null;
      if (oldWs) {
        // Notify direct single-worker gateways with session.close before closing socket so the slot releases cleanly.
        if (!isFreshUserRoll && oldWs.readyState === WebSocket.OPEN) {
          try {
            oldWs.send(JSON.stringify({
              type: 'session.close',
              reason: reason === 'threshold' ? 'rolling_refresh' : reason,
            }));
          } catch {
            // Ignore send errors on closing sockets.
          }
        }
        try {
          oldWs.close();
        } catch {
          // Ignore close errors.
        }
      }
    }

    const backoffDelayMs = !isFreshUserRoll && (reason === 'retry' || attemptIdx > 0)
      ? Math.min(MAX_ROLLING_BACKOFF_MS, this.rollingBackoffMs * (2 ** Math.max(0, attemptIdx - (reason === 'retry' ? 0 : 1))))
      : 0;
    // Allow single-worker direct gateways a brief release pause before re-opening.
    const releaseDelayMs = canResetInPlace || reason === 'retry' ? 0 : this.rollingReleaseDelayMs;
    const delayMs = Math.max(backoffDelayMs, releaseDelayMs);
    const run = () => {
      if (this.manuallyDisconnected || !this.connectOpts || myRollSeq !== this.rollingSeq) return;
      this.pendingRollingRun = null;
      const attemptPromise = canResetInPlace
        ? this.tryInPlaceUpstreamReset(this.connectOpts).then((didReset) => {
            if (didReset) return undefined;
            // Fallback to a fresh socket: bump generation and release old channel first.
            const staleWs = this.ws;
            this.wsGeneration += 1;
            this.ws = null;
            if (staleWs) {
              try {
                staleWs.close();
              } catch {
                // Ignore close errors.
              }
            }
            return this.openSocket(this.connectOpts!, true);
          })
        : this.openSocket(this.connectOpts, true);
      void attemptPromise
        .then(() => this.finishRollingSuccess(myRollSeq))
        .catch((err) => this.handleRollingFailure(myRollSeq, err));
    };

    if (delayMs <= 0) {
      run();
    } else {
      this.pendingRollingRun = run;
      this.rollingRetryTimer = setTimeout(() => {
        this.rollingRetryTimer = null;
        run();
      }, delayMs);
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
    this.maybeTriggerRollingReconnect();
  }

  /** Immediately drop cached video frame on view/target switch, rebind, carousel, or share end. */
  invalidateVisionFrame(): void {
    this.latestFrameBase64 = null;
    this.latestFrameTargetId = null;
    this.latestFrameAt = null;
  }

  private emitResolvedToolCall(
    ws: WebSocket,
    originGen: number,
    callId: string,
    name: string,
    rawArgs: unknown,
  ): void {
    if (!name) return;
    let args: Record<string, unknown> = {};
    if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
      args = rawArgs as Record<string, unknown>;
    } else if (typeof rawArgs === 'string' && rawArgs.trim()) {
      args = parseJsonSafe(rawArgs) ?? {};
    }

    this.toolExecSeq += 1;
    const execToken = `${originGen}:${this.toolExecSeq}:${callId}`;
    this.pendingToolResults.add(execToken);

    const reply = async (result: unknown): Promise<void> => {
      this.pendingToolResults.delete(execToken);
      // Drop stale tool results silently if WS rolled over, closed, or disconnected.
      if (
        originGen !== this.wsGeneration
        || this.ws !== ws
        || !this.sessionReady
        || ws.readyState !== WebSocket.OPEN
      ) {
        return;
      }
      const { serialized, extractedFrames } = prepareToolResultPayload(result);
      if (this.inputMode === 'omni') {
        for (const frame of extractedFrames) {
          void this.sendVisionFrame(frame);
        }
      }
      ws.send(JSON.stringify({
        type: 'input.tool_result',
        tool_call_id: callId,
        content: serialized,
      }));
      this.maybeTriggerRollingReconnect();
    };

    if (this.events?.onToolCall) {
      this.events.onToolCall({ id: callId, name, args, reply });
    } else if (this.executor) {
      void this.executor.executeTool(name as never, args)
        .then((result) => reply(result))
        .catch((err) => reply({ ok: false, error: err instanceof Error ? err.message : 'tool_error' }));
    } else {
      this.pendingToolResults.delete(execToken);
    }
  }

  private handleNativeListenBargeIn(rawText = ''): void {
    const wasActive = this.assistantSpeaking || this.spokenOrAudioActive;
    if (!wasActive) {
      this.maybeTriggerRollingReconnect();
      return;
    }
    const wasSpeaking = this.assistantSpeaking;
    this.clearAssistantSpeaking();
    this.spokenOrAudioActive = false;
    if (rawText.length > 0) {
      const cleanFinal = this.transcriptSanitizer.finish(rawText);
      if (cleanFinal.length > 0 || wasSpeaking) {
        this.events?.onTranscript?.('assistant', cleanFinal, true);
      }
    } else {
      const tail = this.transcriptSanitizer.finish();
      if (tail.length > 0) {
        this.events?.onTranscript?.('assistant', tail, false);
      }
      if (tail.length > 0 || wasSpeaking) {
        this.events?.onTranscript?.('assistant', '', true);
      }
    }
    this.transcriptSanitizer.reset();
    // Server already switched this full-duplex socket back to listening; cut local playback
    // without tearing down or rolling the WebSocket.
    this.events?.onStateChange?.('connected', 'interrupted');
    this.maybeTriggerRollingReconnect();
  }

  private handleMessage(ws: WebSocket, originGen: number, data: unknown): void {
    const msg = parseJsonSafe(data);
    if (!msg) return;
    if (this.sessionReady) {
      this.armLivenessTimer();
    }
    const type = typeof msg.type === 'string' ? msg.type : '';

    if (type === 'session.created') {
      this.clearHandshakeTimer();
      this.sessionReady = true;
      this.pendingInterruptDirective = false;
      this.startUnitClock();
      if (!this.rollingInFlight) {
        this.armLivenessTimer();
      }
      this.events?.onStateChange?.('connected');
      const resolve = this.initResolver;
      this.initResolver = null;
      this.initRejecter = null;
      resolve?.();
      return;
    }

    if (type === 'session.closed') {
      const reason = typeof msg.reason === 'string' ? msg.reason : 'session_closed';
      if (this.initRejecter) {
        this.clearHandshakeTimer();
        this.clearLivenessTimer();
        this.clearAssistantSpeaking();
        this.sessionReady = false;
        this.connected = false;
        this.stopUnitClock();
        this.invalidateVisionFrame();
        const reject = this.initRejecter;
        this.initResolver = null;
        this.initRejecter = null;
        if (!this.rollingInFlight) {
          this.events?.onStateChange?.('error', reason);
        }
        reject(new Error(reason));
        return;
      }
      if (!this.manuallyDisconnected && this.connectOpts && !isNonRecoverableCloseReason(reason)) {
        this.scheduleRollingReconnect(reason === 'context_full' ? 'context_full' : 'unexpected_close');
        return;
      }
      this.clearLivenessTimer();
      this.clearAssistantSpeaking();
      this.sessionReady = false;
      this.connected = false;
      this.stopUnitClock();
      this.invalidateVisionFrame();
      this.events?.onStateChange?.('disconnected', reason);
      return;
    }

    if (type === 'response.spoken.delta') {
      const stepsText = extractStepsText(msg.steps, SPOKEN_STEP_KINDS);
      const rawDelta = stepsText.length > 0
        ? stepsText
        : (typeof msg.delta === 'string'
          ? msg.delta
          : (typeof msg.text === 'string' ? msg.text : ''));
      const delta = rawDelta.length > 0 ? this.transcriptSanitizer.pushDelta(rawDelta) : '';
      if (delta.length > 0) {
        this.markAssistantSpeaking();
        this.events?.onTranscript?.('assistant', delta, false);
      }
      const audio = typeof msg.audio_base64 === 'string'
        ? msg.audio_base64
        : (typeof msg.audio === 'string' ? msg.audio : '');
      if (audio.length > 0) {
        this.markAssistantSpeaking();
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
        this.markAssistantSpeaking();
        const sampleRate = typeof msg.sample_rate === 'number' && msg.sample_rate > 0 ? msg.sample_rate : 24_000;
        this.events?.onAudioChunk?.(audio, sampleRate);
      }
      return;
    }

    if (type === 'response.output.delta') {
      const kind = typeof msg.kind === 'string' ? msg.kind : '';
      if (kind === 'listen') {
        this.handleNativeListenBargeIn();
        return;
      }
      if (kind === 'text') {
        const rawText = typeof msg.delta === 'string' ? msg.delta : (typeof msg.text === 'string' ? msg.text : '');
        const text = rawText.length > 0 ? this.transcriptSanitizer.pushDelta(rawText) : '';
        if (text.length > 0) {
          this.markAssistantSpeaking();
          this.events?.onTranscript?.('assistant', text, false);
        }
      } else if (kind === 'audio') {
        const audio = typeof msg.audio_base64 === 'string'
          ? msg.audio_base64
          : (typeof msg.audio === 'string'
            ? msg.audio
            : (typeof msg.delta === 'string' ? msg.delta : ''));
        if (audio.length > 0) {
          this.markAssistantSpeaking();
          const sampleRate = typeof msg.sample_rate === 'number' && msg.sample_rate > 0 ? msg.sample_rate : 24_000;
          this.events?.onAudioChunk?.(audio, sampleRate);
        }
      }
      return;
    }

    if (type === 'response.listen') {
      this.handleNativeListenBargeIn();
      return;
    }

    if (type === 'response.spoken.end' || type === 'response.spoken.done' || type === 'response.unit.committed' || type === 'response.done') {
      const rawText = type === 'response.spoken.end'
        ? (typeof msg.full_text === 'string' ? msg.full_text : (typeof msg.text === 'string' ? msg.text : ''))
        : (typeof msg.text === 'string' ? msg.text : '');
      if (type === 'response.spoken.end' && msg.reason === 'listen') {
        this.handleNativeListenBargeIn(rawText);
        return;
      }
      if (type === 'response.unit.committed') {
        this.legMetricsReceived += 1;
        this.markLegProgress();
        if (rawText) {
          const cleanCommitted = sanitizeAssistantTranscriptText(rawText);
          if (cleanCommitted.length > 0) {
            this.events?.onTranscript?.('assistant', cleanCommitted, true);
          }
        }
        this.maybeTriggerRollingReconnect();
        return;
      }
      const wasSpeaking = this.assistantSpeaking;
      this.clearAssistantSpeaking();
      if (rawText.length > 0) {
        const cleanFinal = this.transcriptSanitizer.finish(rawText);
        if (type === 'response.spoken.end' || type === 'response.spoken.done' || cleanFinal.length > 0 || wasSpeaking) {
          this.events?.onTranscript?.('assistant', cleanFinal, true);
        }
      } else {
        // Append any buffered safe tail as a delta before sending empty final so
        // fleet-registry.appendTranscript does not overwrite earlier turn text.
        const tail = this.transcriptSanitizer.finish();
        if (tail.length > 0) {
          this.events?.onTranscript?.('assistant', tail, false);
        }
        if (type === 'response.spoken.end' || type === 'response.spoken.done' || tail.length > 0 || wasSpeaking) {
          this.events?.onTranscript?.('assistant', '', true);
        }
      }
      this.maybeTriggerRollingReconnect();
      return;
    }

    if (type === 'response.unit.metrics') {
      const metricsObj = (msg.metrics && typeof msg.metrics === 'object' && !Array.isArray(msg.metrics))
        ? (msg.metrics as Record<string, unknown>)
        : msg;
      const kv = metricsObj.kv_cache_length;
      if (typeof kv === 'number' && Number.isFinite(kv) && kv >= 0) {
        this.lastKvCacheLength = kv;
      }
      const wall = metricsObj.wall_clock_ms;
      if (typeof wall === 'number' && Number.isFinite(wall) && wall >= 0) {
        this.lastWallClockMs = wall;
      }
      const gen = metricsObj.generate_ms;
      if (typeof gen === 'number' && Number.isFinite(gen) && gen >= 0) {
        this.lastGenerateMs = gen;
      }
      this.legMetricsReceived += 1;
      this.markLegProgress();
      this.emitMetricsSnapshot();
      this.maybeTriggerRollingReconnect();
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
      if (existing) {
        const stepsArgs = extractStepsText(msg.steps, TOOL_STEP_KINDS);
        existing.args += stepsArgs.length > 0 ? stepsArgs : String(msg.delta ?? msg.arguments ?? '');
      }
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

      // Check error BEFORE emitting a tool call so failed generations never trigger empty calls.
      const toolError = callObj.error !== undefined ? callObj.error : msg.error;
      if (toolError !== undefined && toolError !== null && toolError !== '' && toolError !== false) {
        const errMsg = formatErrorValue(toolError, callObj.message ?? msg.message);
        this.events?.onError?.(new Error(errMsg));
        this.maybeTriggerRollingReconnect();
        return;
      }

      const name = typeof callObj.name === 'string' && callObj.name
        ? callObj.name
        : (accumulated?.name ?? '');
      const rawArgs = callObj.arguments !== undefined
        ? callObj.arguments
        : (accumulated?.args ?? {});
      this.emitResolvedToolCall(ws, originGen, callId, name, rawArgs);
      this.maybeTriggerRollingReconnect();
      return;
    }

    if (type === 'response.interrupted') {
      this.clearAssistantSpeaking();
      this.spokenOrAudioActive = false;
      this.transcriptSanitizer.reset();
      this.events?.onStateChange?.('connected', 'interrupted');
      this.maybeTriggerRollingReconnect();
      return;
    }

    if (type === 'error') {
      const errMsg = formatErrorValue(msg.error, msg.message);
      const err = new Error(errMsg);
      this.events?.onError?.(err);
      if (this.initRejecter) {
        const reject = this.initRejecter;
        this.initResolver = null;
        this.initRejecter = null;
        this.stopUnitClock();
        if (!this.rollingInFlight) {
          this.events?.onStateChange?.('error', errMsg);
        }
        reject(err);
      }
    }
  }

  private async openSocket(opts: MiniCpmOConnectOptions, isRolling: boolean): Promise<void> {
    this.sessionReady = false;
    this.initSent = false;
    this.assistantSpeaking = false;
    this.spokenOrAudioActive = false;
    this.transcriptSanitizer.reset();
    this.unitSeq = 0;
    this.legMetricsReceived = 0;
    this.lastKvCacheLength = 0;
    this.lastWallClockMs = undefined;
    this.lastGenerateMs = undefined;
    this.stopUnitClock();
    this.clearHandshakeTimer();
    this.bufferedAudio = [];
    this.bufferedAudioLen = 0;
    if (!isRolling) {
      this.invalidateVisionFrame();
    }
    this.activeTools.clear();
    this.pendingToolResults.clear();
    if (!isRolling) {
      this.events?.onStateChange?.('connecting');
    }

    this.wsGeneration += 1;
    const myGen = this.wsGeneration;
    let lastSocketErrorCode: string | null = null;
    const url = normalizeRealtimeWsUrl(opts.config.endpointUrl);
    await new Promise<void>((resolve, reject) => {
      const ws = this.createWebSocket(url, ['map.realtime']);
      this.ws = ws;
      this.initResolver = resolve;
      this.initRejecter = reject;
      this.handshakeTimer = setTimeout(() => {
        this.handshakeTimer = null;
        if (myGen !== this.wsGeneration || !this.initRejecter) return;
        const rej = this.initRejecter;
        this.initResolver = null;
        this.initRejecter = null;
        this.connected = false;
        this.sessionReady = false;
        this.stopUnitClock();
        this.ws = null;
        this.wsGeneration += 1;
        try {
          ws.close();
        } catch {
          // Ignore close errors.
        }
        const err = new Error('live_control_handshake_timeout');
        if (!isRolling) {
          this.events?.onStateChange?.('error', err.message);
        }
        rej(err);
      }, this.rollHandshakeTimeoutMs);

      ws.addEventListener('open', () => {
        if (myGen !== this.wsGeneration || this.initSent || this.ws !== ws) return;
        this.initSent = true;
        this.connected = true;
        this.sendJson({ type: 'session.init', payload: this.buildInitPayload(opts, isRolling) });
      });

      ws.addEventListener('message', (event) => {
        if (myGen !== this.wsGeneration || this.ws !== ws) return;
        this.handleMessage(ws, myGen, (event as MessageEvent).data);
      });

      ws.addEventListener('error', (event) => {
        if (myGen !== this.wsGeneration || this.ws !== ws) return;
        const rawCode = event && typeof event === 'object' && 'code' in event
          ? (event as { code?: unknown }).code
          : undefined;
        const errMsg = typeof rawCode === 'string' && rawCode.trim()
          ? rawCode.trim()
          : 'live_control_ws_error';
        lastSocketErrorCode = errMsg;
        const err = new Error(errMsg);
        this.events?.onError?.(err);
        if (this.initRejecter) {
          this.clearHandshakeTimer();
          const rej = this.initRejecter;
          this.initResolver = null;
          this.initRejecter = null;
          this.stopUnitClock();
          if (!isRolling && !this.rollingInFlight) {
            this.events?.onStateChange?.('error', err.message);
          }
          rej(err);
        }
      });

      ws.addEventListener('close', (event) => {
        if (myGen !== this.wsGeneration || this.ws !== ws) return;
        this.clearHandshakeTimer();
        this.clearLivenessTimer();
        this.clearAssistantSpeaking();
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
          const closeReason = event && typeof event === 'object' && 'reason' in event
            ? String((event as { reason?: unknown }).reason ?? '').trim()
            : '';
          const err = new Error(lastSocketErrorCode || closeReason || 'live_control_ws_closed_before_ready');
          if (!isRolling && !this.rollingInFlight) {
            this.events?.onStateChange?.('error', err.message);
          }
          rej(err);
          return;
        }
        if (this.rollingInFlight) {
          const closeReason = (event && typeof event === 'object' && 'reason' in event
            ? String((event as { reason?: unknown }).reason ?? '').trim()
            : '') || (lastSocketErrorCode && isNonRecoverableCloseReason(lastSocketErrorCode) ? lastSocketErrorCode : '');
          if (closeReason && isNonRecoverableCloseReason(closeReason)) {
            this.abortRollingForFatalError(closeReason);
          }
          return;
        }
        if (wasConnected && !this.rollingInFlight) {
          const closeReason = (event && typeof event === 'object' && 'reason' in event
            ? String((event as { reason?: unknown }).reason ?? '').trim()
            : '') || (lastSocketErrorCode && isNonRecoverableCloseReason(lastSocketErrorCode) ? lastSocketErrorCode : '');
          if (!this.manuallyDisconnected && this.connectOpts && !isNonRecoverableCloseReason(closeReason)) {
            this.scheduleRollingReconnect('unexpected_close');
            return;
          }
          this.events?.onStateChange?.('disconnected', closeReason || undefined);
        }
      });
    });
  }

  async connect(opts: MiniCpmOConnectOptions): Promise<void> {
    this.connectOpts = opts;
    this.createWebSocket = opts.createWebSocket ?? this.defaultCreateWebSocket;
    this.events = opts.events;
    this.executor = opts.executor;
    this.manuallyDisconnected = false;
    this.rollingInFlight = false;
    this.rollingReason = null;
    this.rollingSeq += 1;
    this.pendingInterruptDirective = false;
    this.pendingConnectResolver = null;
    this.pendingConnectRejecter = null;
    this.rollingRetryCount = 0;
    this.rollingReconnectCount = 0;
    this.clearRollingTimer();
    const extra = opts.config.extraConfig;
    this.inputMode = opts.inputModeOverride
      ? (opts.inputModeOverride === 'audio' ? 'audio' : 'omni')
      : (extra?.inputMode === 'audio' ? 'audio' : 'omni');
    this.rollKvThreshold = readPositiveNumber(extra, 'rollKvThreshold', DEFAULT_ROLL_KV_THRESHOLD);
    this.rollUnitThreshold = readPositiveNumber(extra, 'rollUnitThreshold', DEFAULT_ROLL_UNIT_THRESHOLD);
    this.maxRollingRetries = Math.max(1, Math.floor(readPositiveNumber(extra, 'maxRollingRetries', DEFAULT_MAX_ROLLING_RETRIES)));
    this.rollingBackoffMs = readNonNegativeNumber(extra, 'rollingBackoffMs', DEFAULT_ROLLING_BACKOFF_MS);
    this.rollingReleaseDelayMs = readNonNegativeNumber(extra, 'rollingReleaseDelayMs', DEFAULT_ROLLING_RELEASE_DELAY_MS);
    this.rollHandshakeTimeoutMs = readPositiveNumber(extra, 'rollHandshakeTimeoutMs', DEFAULT_HANDSHAKE_TIMEOUT_MS);
    this.speakingStuckTimeoutMs = readNonNegativeNumber(extra, 'speakingStuckTimeoutMs', DEFAULT_SPEAKING_STUCK_TIMEOUT_MS);
    this.livenessTimeoutMs = readNonNegativeNumber(extra, 'livenessTimeoutMs', DEFAULT_LIVENESS_TIMEOUT_MS);
    await this.openSocket(opts, false);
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

  setInputMode(mode: 'audio' | 'multimodal'): void {
    const mapped: 'audio' | 'omni' = mode === 'audio' ? 'audio' : 'omni';
    if (this.inputMode === mapped) return;
    this.inputMode = mapped;
    if (mapped === 'audio') {
      this.invalidateVisionFrame();
    }
    if (
      this.connectOpts
      && !this.manuallyDisconnected
      && (this.sessionReady || this.connected || this.rollingInFlight)
    ) {
      this.scheduleRollingReconnect('mode_switch');
    }
  }

  async sendVisionFrame(frame: LiveVisionFrame): Promise<void> {
    if (!this.sessionReady || this.inputMode !== 'omni' || !frame.dataBase64) return;
    // Only cache the latest frame; the single audio-unit clock sends audio + latest frame together.
    if (this.latestFrameTargetId !== null && this.latestFrameTargetId !== frame.targetId) {
      this.invalidateVisionFrame();
    }
    this.latestFrameBase64 = frame.dataBase64;
    this.latestFrameTargetId = frame.targetId;
    this.latestFrameAt = Date.now();
  }

  async sendToolResult(callId: string, result: unknown): Promise<void> {
    const { serialized, extractedFrames } = prepareToolResultPayload(result);
    if (this.inputMode === 'omni' && this.sessionReady) {
      for (const frame of extractedFrames) {
        void this.sendVisionFrame(frame);
      }
    }
    this.sendJson({
      type: 'input.tool_result',
      tool_call_id: callId,
      content: serialized,
    });
  }

  async sendText(text: string): Promise<void> {
    if (!this.isReady()) {
      throw new Error('live_control_provider_not_ready');
    }
    this.eventSeq += 1;
    this.sendJson({
      type: 'input.standalone_event',
      event_id: `ev_${this.eventSeq}`,
      content: text,
    });
  }

  async interrupt(): Promise<void> {
    this.assistantSpeaking = false;
    this.spokenOrAudioActive = false;
    this.transcriptSanitizer.reset();
    this.stopUnitClock();
    this.bufferedAudio = [];
    this.bufferedAudioLen = 0;
    this.activeTools.clear();
    this.pendingToolResults.clear();

    if (this.manuallyDisconnected || !this.connectOpts || (!this.ws && !this.rollingInFlight)) {
      this.pendingInterruptDirective = false;
      this.rollingReason = null;
      return;
    }

    // Coalesce rapid repeated interrupts while an interrupt roll is already connecting.
    if (this.rollingInFlight && this.rollingReason === 'interrupt' && !this.sessionReady) {
      return;
    }

    // If a socket has not sent session.init yet, attach the silence directive without
    // opening a redundant concurrent socket.
    if (!this.sessionReady && !this.initSent && this.ws) {
      this.pendingInterruptDirective = true;
      if (this.rollingInFlight) {
        this.rollingReason = 'interrupt';
        this.rollingRetryCount = 0;
      }
      return;
    }

    const oldWs = this.ws;
    if (oldWs && oldWs.readyState === WebSocket.OPEN) {
      try {
        oldWs.send(JSON.stringify({ type: 'session.close', reason: 'user_interrupted' }));
      } catch {
        // Ignore send errors on closing sockets.
      }
    }

    this.pendingInterruptDirective = true;
    this.scheduleRollingReconnect('interrupt');
  }

  async disconnect(): Promise<void> {
    this.manuallyDisconnected = true;
    this.rollingInFlight = false;
    this.rollingReason = null;
    this.rollingSeq += 1;
    this.pendingInterruptDirective = false;
    this.clearRollingTimer();
    this.clearHandshakeTimer();
    this.clearSpeakingStuckTimer();
    this.clearLivenessTimer();
    this.wsGeneration += 1;
    this.connected = false;
    this.sessionReady = false;
    this.clearAssistantSpeaking();
    this.spokenOrAudioActive = false;
    this.transcriptSanitizer.reset();
    this.stopUnitClock();
    this.bufferedAudio = [];
    this.bufferedAudioLen = 0;
    this.invalidateVisionFrame();
    this.activeTools.clear();
    this.pendingToolResults.clear();
    if (this.initRejecter) {
      const rej = this.initRejecter;
      this.initResolver = null;
      this.initRejecter = null;
      rej(new Error('live_control_disconnected'));
    }
    if (this.pendingConnectRejecter) {
      const rej = this.pendingConnectRejecter;
      this.pendingConnectResolver = null;
      this.pendingConnectRejecter = null;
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
