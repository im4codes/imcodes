import {
  REMOTE_VOICE_AUDIO_CODEC_OPUS,
  REMOTE_VOICE_AUDIO_CODEC_PCM16,
  REMOTE_VOICE_WS_PATH,
  isValidRemoteVoiceModelRegistration,
  sanitizeRemoteVoiceProviderErrorCode,
  type RemoteVoiceAudioCodec,
  type RemoteVoiceInboundFrame,
  type RemoteVoiceProviderRegisterFrame,
  type RemoteVoiceServerFrame,
} from '@shared/remote-voice.js';
import { fetchRemoteVoiceWsTicket, getApiBaseUrl } from './api.js';
import {
  getPcAppBridge,
  isPcAppInlineVoiceSupported,
  type PcAppBridge,
  type PcAppRemoteVoiceEvent,
  type PcAppRemoteVoiceProviderInfo,
} from './native-platform.js';
import {
  concatInt16Arrays,
  createRemoteVoiceOpusDecoder,
  decodeBase64ToBytes,
  encodeBytesToBase64,
  probeRemoteVoiceOpusAvailable,
  type RemoteVoiceOpusDecoder,
} from './remote-voice-opus.js';

const RECONNECT_INITIAL_MS = 1_000;
const RECONNECT_MAX_MS = 15_000;
const PING_INTERVAL_MS = 25_000;
const PONG_TIMEOUT_MS = 40_000;

export interface RemoteVoiceProviderDeps {
  isSupported?: () => boolean;
  getBridge?: () => PcAppBridge | null;
  fetchTicket?: () => Promise<{ ticket: string }>;
  getWsBaseUrl?: () => string;
  createSocket?: (url: string) => WebSocket;
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
  probeOpusAvailable?: () => Promise<boolean>;
  createOpusDecoder?: () => Promise<RemoteVoiceOpusDecoder | null>;
}

let _localPcAppDeviceId: string | null = null;

export function getLocalPcAppRemoteDeviceId(): string | null {
  return _localPcAppDeviceId;
}

export function setLocalPcAppRemoteDeviceIdForTesting(deviceId: string | null): void {
  _localPcAppDeviceId = deviceId;
}

function buildRemoteVoiceWsUrl(wsBaseUrl: string, ticket: string): string {
  const cleanBase = wsBaseUrl.replace(/^http/, 'ws').replace(/\/$/, '');
  return `${cleanBase}${REMOTE_VOICE_WS_PATH}?ticket=${encodeURIComponent(ticket)}`;
}

export class RemoteVoiceProviderController {
  private readonly deps: RemoteVoiceProviderDeps;
  private running = false;
  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectAttempt = 0;
  private connectionGen = 0;
  private unsubIpc: (() => void) | null = null;
  private removeWakeListeners: (() => void) | null = null;
  private currentInfo: PcAppRemoteVoiceProviderInfo | null = null;
  private activeSessionId: string | null = null;
  private activeSessionCodec: RemoteVoiceAudioCodec = REMOTE_VOICE_AUDIO_CODEC_PCM16;
  private activeSessionDecoder: RemoteVoiceOpusDecoder | null = null;
  private opusAvailable = false;
  private opusProbeInFlight = false;
  private lastActivityAt = 0;
  private frameQueueState: { queue: Promise<void>; depth: number } = { queue: Promise.resolve(), depth: 0 };
  private frameEnqueueSeq = 0;
  private abortedAllUntilSeq = 0;
  private abortedUntilSeqBySession = new Map<string, number>();

  constructor(deps: RemoteVoiceProviderDeps = {}) {
    this.deps = deps;
  }

  private getVoiceBridge(): NonNullable<PcAppBridge['voice']> | null {
    const supported = this.deps.isSupported ? this.deps.isSupported() : isPcAppInlineVoiceSupported();
    if (!supported) return null;
    const bridge = this.deps.getBridge ? this.deps.getBridge() : getPcAppBridge();
    const voice = bridge?.voice;
    if (!voice || typeof voice.getRemoteProviderInfo !== 'function') return null;
    return voice;
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private releaseActiveDecoder(): void {
    const dec = this.activeSessionDecoder;
    this.activeSessionDecoder = null;
    this.activeSessionCodec = REMOTE_VOICE_AUDIO_CODEC_PCM16;
    if (dec) {
      dec.free();
    }
  }

  private ensureOpusProbed(): void {
    if (this.opusAvailable || this.opusProbeInFlight) return;
    this.opusProbeInFlight = true;
    const probe = this.deps.probeOpusAvailable ?? probeRemoteVoiceOpusAvailable;
    void probe()
      .then((available) => {
        if (!available) return;
        this.opusAvailable = true;
        if (this.running && this.ws && this.ws.readyState === WebSocket.OPEN && this.currentInfo?.ready) {
          this.sendRegistration();
        }
      })
      .catch(() => {
        // Stay on pcm16 when Opus probe fails.
      })
      .finally(() => {
        this.opusProbeInFlight = false;
      });
  }

  private abortActiveSession(): void {
    this.releaseActiveDecoder();
    if (!this.activeSessionId) return;
    const sid = this.activeSessionId;
    this.activeSessionId = null;
    void this.getVoiceBridge()?.stopRemoteSession?.({ sessionId: sid, abort: true }).catch(() => {});
  }

  private detachSocket(options?: { closeCode?: number; closeReason?: string }): void {
    this.clearTimers();
    this.abortedAllUntilSeq = 0;
    this.abortedUntilSeqBySession.clear();
    this.frameQueueState = { queue: Promise.resolve(), depth: 0 };
    const ws = this.ws;
    this.ws = null;
    this.abortActiveSession();
    if (ws && options?.closeCode !== undefined) {
      try {
        ws.close(options.closeCode, options.closeReason);
      } catch {
        // Ignore close errors.
      }
    }
  }

  private closeSocket(): void {
    this.detachSocket({ closeCode: 1000, closeReason: 'provider_stopped' });
  }

  private safeSend(frame: RemoteVoiceInboundFrame): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(frame));
    } catch {
      // Close/error handlers trigger reconnect when needed.
    }
  }

  private sendRegistration(): void {
    const info = this.currentInfo;
    if (!info || !info.ready) return;
    if (!isValidRemoteVoiceModelRegistration(info.model, info.modelLabel)) return;
    const supportedCodecs: RemoteVoiceAudioCodec[] | undefined = this.opusAvailable
      ? [REMOTE_VOICE_AUDIO_CODEC_OPUS, REMOTE_VOICE_AUDIO_CODEC_PCM16]
      : undefined;
    const frame: RemoteVoiceProviderRegisterFrame = {
      type: 'voice.provider.register',
      deviceId: info.deviceId,
      ...(info.deviceName ? { deviceName: info.deviceName } : {}),
      ...(info.hostname ? { hostname: info.hostname } : {}),
      ...(info.localServerId ? { localServerId: info.localServerId } : {}),
      model: info.model,
      modelLabel: info.modelLabel,
      ready: info.ready,
      busy: info.busy,
      ...(supportedCodecs ? { supportedCodecs } : {}),
    };
    this.safeSend(frame);
  }

  private handleIpcEvent(ev: PcAppRemoteVoiceEvent): void {
    if (!this.running || !ev || typeof ev.type !== 'string') return;
    if (ev.type === 'provider.info') {
      this.currentInfo = ev.info;
      if (ev.info?.deviceId) {
        _localPcAppDeviceId = ev.info.deviceId;
      }
      if (!ev.info || !ev.info.ready) {
        // Unregister immediately when switched to system speech or model becomes unavailable.
        this.closeSocket();
        return;
      }
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.sendRegistration();
      } else if (
        (!this.ws || this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING)
        && this.reconnectTimer === null
      ) {
        if (this.ws) {
          this.detachSocket();
        }
        this.reconnectAttempt = 0;
        void this.connectOnce();
      }
      return;
    }

    if (!this.activeSessionId || ev.sessionId !== this.activeSessionId) return;

    if (ev.type === 'voice.session.ready') {
      this.safeSend({
        type: 'voice.session.ready',
        sessionId: ev.sessionId,
        ...(this.activeSessionCodec === REMOTE_VOICE_AUDIO_CODEC_OPUS
          ? { codec: REMOTE_VOICE_AUDIO_CODEC_OPUS }
          : {}),
      });
      return;
    }
    if (ev.type === 'voice.session.result') {
      // Forward transcripts directly over WS — never log remote speech content.
      this.safeSend({
        type: 'voice.session.result',
        sessionId: ev.sessionId,
        text: ev.text,
        isFinal: ev.isFinal,
      });
      return;
    }
    if (ev.type === 'voice.session.end') {
      this.activeSessionId = null;
      this.releaseActiveDecoder();
      this.safeSend({ type: 'voice.session.end', sessionId: ev.sessionId });
      return;
    }
    if (ev.type === 'voice.session.error') {
      this.activeSessionId = null;
      this.releaseActiveDecoder();
      this.safeSend({
        type: 'voice.session.error',
        sessionId: ev.sessionId,
        code: sanitizeRemoteVoiceProviderErrorCode(ev.code),
      });
    }
  }

  private enqueueServerFrame(raw: unknown, expectedWs: WebSocket, expectedGen: number): void {
    let parsed: RemoteVoiceServerFrame;
    try {
      parsed = (typeof raw === 'string' ? JSON.parse(raw) : raw) as RemoteVoiceServerFrame;
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') return;
    if (parsed.type === 'pong') return;
    if (parsed.type === 'voice.provider.ping') {
      this.safeSend({ type: 'voice.provider.pong' });
      return;
    }

    const seq = ++this.frameEnqueueSeq;
    const sid = 'sessionId' in parsed && typeof parsed.sessionId === 'string' ? parsed.sessionId : '';
    const state = this.frameQueueState;
    const queueWasBusy = state.depth > 0;
    if (parsed.type === 'voice.session.abort') {
      if (sid === '*') {
        this.abortedAllUntilSeq = seq;
        this.activeSessionId = null;
        this.releaseActiveDecoder();
      } else if (sid) {
        this.abortedUntilSeqBySession.set(sid, seq);
        if (this.activeSessionId === sid) {
          this.activeSessionId = null;
          this.releaseActiveDecoder();
        }
      }
      // Wake any in-flight startRemoteSession / stopRemoteSession(abort=false) that may be
      // blocking frameQueueState.queue so abort never deadlocks behind a 1s..45s drain/start.
      if (queueWasBusy && sid) {
        const bridge = this.getVoiceBridge();
        if (bridge) {
          void bridge.stopRemoteSession?.({ sessionId: sid, abort: true }).catch(() => {});
        }
      }
    }

    // Serialize all stateful session frames per connection generation so start, audio chunks,
    // stop, and abort always execute in strict wire order against Electron voice-ipc.
    state.depth += 1;
    const run = async (): Promise<void> => {
      try {
        if (!this.running || this.ws !== expectedWs || expectedGen !== this.connectionGen) return;
        await this.handleParsedServerFrame(parsed, expectedWs, expectedGen, seq);
      } finally {
        state.depth -= 1;
      }
    };
    if (state.depth === 1) {
      // Queue was idle: invoke synchronously up to first await so immediate callers observe
      // synchronous IPC dispatch while later overlapping frames chain behind it.
      state.queue = run().catch(() => {});
    } else {
      state.queue = state.queue
        .catch(() => {})
        .then(run)
        .catch(() => {});
    }
  }

  private async handleParsedServerFrame(
    parsed: RemoteVoiceServerFrame,
    expectedWs: WebSocket,
    expectedGen: number,
    seq: number,
  ): Promise<void> {
    const voice = this.getVoiceBridge();
    if (!voice) return;

    const sid = 'sessionId' in parsed && typeof parsed.sessionId === 'string' ? parsed.sessionId : '';
    const abortedUntilSeq = sid
      ? Math.max(this.abortedUntilSeqBySession.get(sid) ?? 0, this.abortedAllUntilSeq)
      : this.abortedAllUntilSeq;
    if (
      (parsed.type === 'voice.session.start' || parsed.type === 'voice.session.audio' || parsed.type === 'voice.session.stop')
      && abortedUntilSeq > seq
    ) {
      return;
    }

    if (parsed.type === 'voice.session.start') {
      this.releaseActiveDecoder();
      this.activeSessionId = parsed.sessionId;
      let sessionDecoder: RemoteVoiceOpusDecoder | null = null;
      let negotiatedCodec: RemoteVoiceAudioCodec = REMOTE_VOICE_AUDIO_CODEC_PCM16;
      if (parsed.codec === REMOTE_VOICE_AUDIO_CODEC_OPUS) {
        const createDec = this.deps.createOpusDecoder ?? createRemoteVoiceOpusDecoder;
        sessionDecoder = await createDec().catch(() => null);
        const stillValidAfterDec = this.running
          && this.ws === expectedWs
          && expectedGen === this.connectionGen
          && this.activeSessionId === parsed.sessionId;
        if (!stillValidAfterDec) {
          sessionDecoder?.free();
          return;
        }
        if (sessionDecoder) {
          negotiatedCodec = REMOTE_VOICE_AUDIO_CODEC_OPUS;
          this.activeSessionDecoder = sessionDecoder;
          this.activeSessionCodec = REMOTE_VOICE_AUDIO_CODEC_OPUS;
        }
      }
      const res = await voice.startRemoteSession?.({
        sessionId: parsed.sessionId,
        ...(parsed.locale ? { locale: parsed.locale } : {}),
        ...(Array.isArray(parsed.hotwords) && parsed.hotwords.length > 0 ? { hotwords: parsed.hotwords } : {}),
      }).catch(() => ({ ok: false, error: 'not_ready' }));
      const stillValid = this.running
        && this.ws === expectedWs
        && expectedGen === this.connectionGen
        && this.activeSessionId === parsed.sessionId;
      if (!stillValid) {
        if (this.activeSessionDecoder === sessionDecoder) {
          this.releaseActiveDecoder();
        } else {
          sessionDecoder?.free();
        }
        if (res?.ok) {
          void voice.stopRemoteSession?.({ sessionId: parsed.sessionId, abort: true }).catch(() => {});
        }
        return;
      }
      if (!res || !res.ok) {
        this.activeSessionId = null;
        this.releaseActiveDecoder();
        const code = res?.error === 'busy' ? 'provider_busy' : 'provider_not_ready';
        this.safeSend({ type: 'voice.session.error', sessionId: parsed.sessionId, code });
        return;
      }
      this.activeSessionCodec = negotiatedCodec;
      return;
    }

    if (parsed.type === 'voice.session.audio') {
      if (this.activeSessionId !== parsed.sessionId) return;
      let pcmBase64: string;
      if (parsed.codec === REMOTE_VOICE_AUDIO_CODEC_OPUS) {
        const decoder = this.activeSessionDecoder;
        if (!decoder) {
          this.safeSend({
            type: 'voice.session.error',
            sessionId: parsed.sessionId,
            code: 'invalid_frame',
          });
          return;
        }
        const decodedChunks: Int16Array[] = [];
        try {
          for (let i = 0; i < parsed.opusPacketsBase64.length; i += 1) {
            const rawBytes = decodeBase64ToBytes(parsed.opusPacketsBase64[i]!);
            const pcm = decoder.decodePacket(rawBytes);
            if (pcm.length > 0) {
              decodedChunks.push(pcm);
            }
          }
        } catch {
          return;
        }
        if (decodedChunks.length === 0) return;
        const merged = concatInt16Arrays(decodedChunks);
        const bytes = new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
        pcmBase64 = encodeBytesToBase64(bytes);
      } else {
        pcmBase64 = parsed.pcmBase64;
      }
      const res = await voice.pushRemotePcm?.({
        sessionId: parsed.sessionId,
        pcmBase64,
      }).catch(() => ({ ok: false, error: 'worker_write_failed' }));
      if (!this.running || this.ws !== expectedWs || expectedGen !== this.connectionGen) return;
      if (res && !res.ok && res.error === 'session_not_found') {
        this.safeSend({
          type: 'voice.session.error',
          sessionId: parsed.sessionId,
          code: 'session_not_found',
        });
      }
      return;
    }

    if (parsed.type === 'voice.session.stop') {
      await voice.stopRemoteSession?.({ sessionId: parsed.sessionId, abort: false }).catch(() => {});
      return;
    }

    if (parsed.type === 'voice.session.abort') {
      if (sid && this.abortedUntilSeqBySession.get(sid) === seq) {
        this.abortedUntilSeqBySession.delete(sid);
      }
      if (parsed.sessionId === '*' || this.activeSessionId === parsed.sessionId) {
        this.activeSessionId = null;
        this.releaseActiveDecoder();
      }
      await voice.stopRemoteSession?.({ sessionId: parsed.sessionId, abort: true }).catch(() => {});
    }
  }

  private reconnectHalfOpenSocket(ws: WebSocket, gen: number): void {
    if (!this.running || this.ws !== ws || gen !== this.connectionGen) return;
    this.detachSocket({ closeCode: 4000, closeReason: 'heartbeat_timeout' });
    this.reconnectAttempt = 0;
    void this.connectOnce();
  }

  private handleWakeOrOnline(): void {
    if (!this.running || !this.currentInfo || !this.currentInfo.ready) return;
    const ws = this.ws;
    if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
      if (ws) {
        this.detachSocket();
      } else {
        this.clearTimers();
      }
      this.reconnectAttempt = 0;
      void this.connectOnce();
      return;
    }
    if (ws.readyState === WebSocket.OPEN) {
      const pongTimeoutMs = this.deps.pongTimeoutMs ?? PONG_TIMEOUT_MS;
      if (Date.now() - this.lastActivityAt >= pongTimeoutMs) {
        this.reconnectHalfOpenSocket(ws, this.connectionGen);
      } else {
        this.safeSend({ type: 'ping' });
      }
    }
  }

  private scheduleReconnect(gen: number): void {
    if (!this.running || gen !== this.connectionGen) return;
    if (!this.currentInfo || !this.currentInfo.ready) return;
    if (this.reconnectTimer !== null) return;
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_INITIAL_MS * Math.pow(2, this.reconnectAttempt));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.running || gen !== this.connectionGen) return;
      void this.connectOnce();
    }, delay);
  }

  private async connectOnce(): Promise<void> {
    if (!this.running) return;
    if (!this.currentInfo || !this.currentInfo.ready) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    if (this.ws) {
      this.detachSocket();
    }

    const gen = ++this.connectionGen;
    let ticket: string;
    try {
      const res = await (this.deps.fetchTicket ? this.deps.fetchTicket() : fetchRemoteVoiceWsTicket());
      ticket = res.ticket;
    } catch {
      this.scheduleReconnect(gen);
      return;
    }

    if (!this.running || gen !== this.connectionGen) return;
    if (!this.currentInfo || !this.currentInfo.ready) return;

    const wsBase = this.deps.getWsBaseUrl ? this.deps.getWsBaseUrl() : getApiBaseUrl();
    const wsUrl = buildRemoteVoiceWsUrl(wsBase, ticket);
    let ws: WebSocket;
    try {
      ws = this.deps.createSocket ? this.deps.createSocket(wsUrl) : new WebSocket(wsUrl);
    } catch {
      this.scheduleReconnect(gen);
      return;
    }
    this.ws = ws;

    const pingIntervalMs = this.deps.pingIntervalMs ?? PING_INTERVAL_MS;
    const pongTimeoutMs = this.deps.pongTimeoutMs ?? PONG_TIMEOUT_MS;

    ws.addEventListener('open', () => {
      if (!this.running || this.ws !== ws || gen !== this.connectionGen) {
        try { ws.close(1000, 'stale'); } catch { /* ignore */ }
        return;
      }
      this.reconnectAttempt = 0;
      this.lastActivityAt = Date.now();
      this.sendRegistration();
      this.ensureOpusProbed();
      if (this.pingTimer !== null) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (!this.running || this.ws !== ws || gen !== this.connectionGen) {
          this.clearTimers();
          return;
        }
        if (Date.now() - this.lastActivityAt >= pongTimeoutMs) {
          this.reconnectHalfOpenSocket(ws, gen);
          return;
        }
        this.safeSend({ type: 'ping' });
      }, pingIntervalMs);
    });

    ws.addEventListener('message', (event) => {
      if (!this.running || this.ws !== ws || gen !== this.connectionGen) return;
      this.lastActivityAt = Date.now();
      this.enqueueServerFrame((event as MessageEvent).data, ws, gen);
    });

    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      this.detachSocket();
      this.scheduleReconnect(gen);
    });

    ws.addEventListener('error', () => {
      // Close event handles cleanup & reconnect.
    });
  }

  async start(): Promise<void> {
    if (this.running) return;
    const voice = this.getVoiceBridge();
    if (!voice) return;
    this.running = true;
    this.reconnectAttempt = 0;

    if (typeof voice.subscribeRemoteEvents === 'function') {
      this.unsubIpc = voice.subscribeRemoteEvents((ev) => this.handleIpcEvent(ev));
    }

    const onOnline = () => { this.handleWakeOrOnline(); };
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        this.handleWakeOrOnline();
      }
    };
    const hasWindow = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
    const hasDocument = typeof document !== 'undefined' && typeof document.addEventListener === 'function';
    if (hasWindow) window.addEventListener('online', onOnline);
    if (hasDocument) document.addEventListener('visibilitychange', onVisibilityChange);
    this.removeWakeListeners = () => {
      if (hasWindow && typeof window.removeEventListener === 'function') {
        window.removeEventListener('online', onOnline);
      }
      if (hasDocument && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };

    try {
      let info = await voice.getRemoteProviderInfo!();
      if (!this.running) return;
      if (info?.busy && this.activeSessionId === null && typeof voice.stopRemoteSession === 'function') {
        await voice.stopRemoteSession({ sessionId: '*', abort: true }).catch(() => {});
        if (!this.running) return;
        info = await voice.getRemoteProviderInfo!();
        if (!this.running) return;
      }
      this.currentInfo = info;
      if (info?.deviceId) {
        _localPcAppDeviceId = info.deviceId;
      }
      if (info && info.ready) {
        await this.connectOnce();
      }
    } catch {
      // Wait for provider.info events or next lifecycle start.
    }
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.connectionGen += 1;
    this.closeSocket();
    this.unsubIpc?.();
    this.unsubIpc = null;
    this.removeWakeListeners?.();
    this.removeWakeListeners = null;
  }
}

export const remoteVoiceProvider = new RemoteVoiceProviderController();
