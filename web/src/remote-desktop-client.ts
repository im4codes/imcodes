import { isKvmTargetOs, type KvmTargetOs } from '@shared/kvm.js';
import { RemoteDesktopTrafficCounter, isTrafficCounter, type RemoteDesktopTraffic } from '@shared/remote-desktop-traffic.js';
import type { RemoteDesktopEncoderSummary } from './remote-desktop-encoder-label.js';
import {
  DecodeTimeMonitor,
  browserDecodeFallbackStore,
  isRawVideoCodecMime,
  markPreferH264,
  shouldPreferH264,
  type DecodeFallbackStore,
} from './remote-desktop-decode-fallback.js';
import { oneWayServerOffsetMs } from '@shared/clock-sync.js';
import {
  REMOTE_DESKTOP_ACCESS_MODE,
  REMOTE_DESKTOP_CAPABILITY,
  REMOTE_DESKTOP_CHANNEL,
  REMOTE_DESKTOP_COMMON_DISPLAY_MODES,
  REMOTE_DESKTOP_CONTROL_KIND,
  REMOTE_DESKTOP_CONTROL_REJECTION,
  REMOTE_DESKTOP_DATA_MSG,
  REMOTE_DESKTOP_DPI_SCALE_PERCENTS,
  REMOTE_DESKTOP_ERROR,
  REMOTE_DESKTOP_HELD_INPUT,
  REMOTE_DESKTOP_INPUT_BLOCKED,
  REMOTE_DESKTOP_KEYBOARD_KIND,
  REMOTE_DESKTOP_LIMITS,
  REMOTE_DESKTOP_MSG,
  REMOTE_DESKTOP_POINTER_KIND,
  REMOTE_DESKTOP_PROTOCOL_VERSION,
  REMOTE_DESKTOP_QUALITY_BITRATE_CAP,
  REMOTE_DESKTOP_ROUTE,
  REMOTE_DESKTOP_SERVER_ID_QUERY,
  REMOTE_DESKTOP_SIGNALING_PATH,
  REMOTE_DESKTOP_STATE,
  REMOTE_DESKTOP_TERMINAL_REASON,
  adaptRemoteDesktopQualityPreference,
  isRemoteDesktopPresentedFrameCompatible,
  isRemoteDesktopQualityPreference,
  normalizeRemoteDesktopQualityPreference,
  validateRemoteDesktopAuthorized,
  validateRemoteDesktopDataMessage,
  validateRemoteDesktopServerMessage,
  type RemoteDesktopAccessMode,
  type RemoteDesktopControlKind,
  type RemoteDesktopControlRejection,
  type RemoteDesktopDisplay,
  type RemoteDesktopInputBlocked,
  type RemoteDesktopQuality,
  type RemoteDesktopQualityPreference,
  type RemoteDesktopRoute,
  type RemoteDesktopServerMessage,
  type RemoteDesktopState,
  type RemoteDesktopStopOrigin,
} from '@shared/remote-desktop.js';
import { DAEMON_MSG } from '@shared/daemon-events.js';
import { PendingWebRtcCandidates, toWebRtcIceServers } from '@shared/webrtc-connectivity.js';
import type { RemoteDesktopBootstrapProof } from '@shared/remote-desktop-access.js';
import {
  apiFetch,
  getApiBaseUrl,
  getControlledNodeAccountUserId,
  getServerAccountUserId,
} from './api.js';
import {
  REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT,
  recordRemoteDesktopBrowserDiagnostic,
  type RemoteDesktopBrowserDiagnosticInput,
} from './remote-desktop-browser-diagnostics.js';
import {
  REMOTE_DESKTOP_MODIFIER_KEY,
  remoteDesktopModifierKind,
  type RemoteDesktopChordKey,
  type RemoteDesktopModifierKind,
} from './remote-desktop-keyboard.js';

const DATA_BUFFER_HIGH_WATER_BYTES = 256 * 1024;
/**
 * How often the newest absolute pointer position is mirrored on the reliable
 * channel.
 *
 * The unreliable pointer channel is the fast path, but it is allowed to drop
 * anything it likes, and on a relayed link it can drop nearly everything —
 * measured on a node whose cursor only ever moved when a click carried a
 * position with it. This interval is therefore the floor on how smoothly the
 * remote cursor can follow, so it is set for following rather than for the
 * occasional correction.
 */
const POINTER_RELIABLE_SYNC_INTERVAL_MS = 40;
const POINTER_RETRY_MAX_BACKOFF_MS = 320;
const HIDDEN_STATS_POLL_INTERVAL_MS = 5_000;
const DATA_BUFFER_LOW_WATER_BYTES = 64 * 1024;
const DEFAULT_ICE_CANDIDATE_POOL_SIZE = 2;
// Let the server own the authoritative negotiation deadline and reason.  The
// browser guard is only a final escape hatch if that terminal frame is lost.
const START_TIMEOUT_MS = REMOTE_DESKTOP_LIMITS.NEGOTIATION_TIMEOUT_MS + 5_000;
const INPUT_ACK_TIMEOUT_MS = 3_000;
// A paste transfer is bounded independently from the generic input ack.  If a
// worker or SCTP association disappears after accepting the chunks, the
// viewer must not remain permanently locked out of subsequent pastes.
const PASTE_TRANSFER_TIMEOUT_MS = 10_000;
/**
 * How long a display-mode, scale or monitor change may take before the session
 * is declared dead.
 *
 * Changing a mode tears the capture stack down and rebuilds it: Windows applies
 * the mode, DXGI duplication is re-created and re-probed, and a node whose
 * adapter never presents falls back to GDI before the first frame of the new
 * layout exists. Measured on such a node that is seconds of work, and five of
 * them was short enough to turn an ordinary resolution switch into a peer
 * failure and a reconnect.
 */
const LAYOUT_TRANSITION_TIMEOUT_MS = 20_000;
/** Latency guard thresholds (see RemoteDesktopClient.observeLatency). */
const LATENCY_GUARD = {
  /**
   * Lateness is a RISE over the lowest round trip this path has shown, not an
   * absolute figure: a phone on 5G across regions sits at ~300 ms all the
   * time, and an absolute 300 ms threshold held it at the 350 kbps floor
   * (360p5) forever -- the 150 ms "healthy" mark it needed to recover was
   * never reachable.
   */
  LATE_RTT_RISE_MS: 200,
  LATE_BUFFER_MS: 250,
  HEALTHY_RTT_RISE_MS: 80,
  HEALTHY_BUFFER_MS: 120,
  /**
   * A still screen sends a frame or two a second and next to no bytes; it
   * says nothing about congestion, and stepping down from its near-zero
   * throughput sent the cap straight to the floor.
   */
  MIN_ACTIVE_FPS: 5,
  STEP_DOWN_SAMPLES: 3,
  STEP_UP_SAMPLES: 15,
  STEP_DOWN_FACTOR: 0.6,
  STEP_UP_FACTOR: 1.5,
  MIN_BPS: 350_000,
  MAX_BPS: 15_000_000,
  DIRECT_MIN_BPS: 15_000_000,
  DIRECT_MAX_BPS: REMOTE_DESKTOP_QUALITY_BITRATE_CAP.MAX_VIEWER_BPS,
  MIN_DROPPED_FRAMES_PER_SAMPLE: 3,
  DROPPED_RATIO_THRESHOLD: 0.1,
  MIN_DECODED_FRAMES_PER_SAMPLE: 3,
} as const;

const CLIPBOARD_REQUEST_TIMEOUT_MS = 2_000;

export interface RemoteDesktopConnectTimings {
  wsConnectedMs?: number;
  authorizedMs?: number;
  offerCreatedMs?: number;
  answerMs?: number;
  iceConnectedMs?: number;
  topologyMs?: number;
  firstFrameMs?: number;
}

export interface RemoteDesktopSnapshot {
  /** Measured WebRTC transport bytes for this viewer connection. */
  traffic?: RemoteDesktopTraffic;
  state: RemoteDesktopState;
  mode: RemoteDesktopAccessMode;
  inputEpoch: number;
  inputEnabled: boolean;
  /** True when control channels and active control authority allow sending unlock. */
  unlockEnabled?: boolean;
  /** Capability advertised by the current worker; absent on older workers. */
  atomicButtonClick?: boolean;
  /** The worker honours viewer quality preferences (older workers do not). */
  qualityPreferenceSupported?: boolean;
  /** ...including Ultra (2160 and a raised bitrate ceiling). */
  qualityUltraSupported?: boolean;
  /** ...including maxFps 0/120/240 and uncapped direct P2P bandwidth. */
  qualityFpsUncappedSupported?: boolean;
  /** Ceiling of the relay this session was handed (its TURN tier), if any. */
  relayBitrateCapBps?: number;
  route?: RemoteDesktopRoute;
  displays: RemoteDesktopDisplay[];
  selectedDisplayId?: string;
  layoutRevision: number;
  /**
   * Live stream quality. The browser measures resolution, frame rate,
   * bitrate, round trip and dropped frames itself from its own WebRTC stats,
   * so these are present on every platform; `preset` / `encoderClass` exist
   * only when the worker reports them (Windows today).
   */
  quality?: Omit<RemoteDesktopQuality, 'type' | 'protocolVersion' | 'sessionId' | 'sequence' | 'preset' | 'encoderClass'>
    & Partial<Pick<RemoteDesktopQuality, 'preset' | 'encoderClass'>>;
  /** What is ACTUALLY encoding the picture (codec, implementation, encoder name),
   *  from the worker's encoder message. Absent for a node that does not send it
   *  (Windows, Linux, an older macOS node): the status bar then keeps its
   *  `quality.encoderClass` text. */
  encoder?: RemoteDesktopEncoderSummary;
  stream: MediaStream | null;
  audioStream?: MediaStream | null;
  audioEnabled?: boolean;
  /** Monotonic peer/media authority generation; unchanged for in-place quality updates. */
  streamGeneration?: number;
  terminalReason?: string;
  error?: string;
  /** Server-authoritative retry guidance for an ERROR response. */
  retryable?: boolean;
  /** A requested mode change was rejected while the live session stayed up. */
  modeError?: string;
  viewerCount?: number;
  controllerCount?: number;
  /** The node is showing the Windows sign-in/lock screen. */
  signInScreen?: boolean;
  /** That node holds a stored secret it can be asked to type. */
  unlockAvailable?: boolean;
  /** Present only while input is off, naming what the node is waiting on. */
  inputBlocked?: RemoteDesktopInputBlocked;
  /** Target OS detected via AIKVM USB bridge, if available. */
  kvmTargetOs?: KvmTargetOs | null;
  /**
   * Pointer moves this client has actually put on the wire. A remote cursor
   * that only jumps on click is either a browser that never produced the
   * moves or a node that never applied them, and those need opposite fixes —
   * this is the number that tells the two apart from the session itself.
   */
  /**
   * Moves that actually left on the best-effort pointer channel, and the
   * subset mirrored on the reliable one. Split because "the cursor does not
   * follow" has two very different causes -- nothing sent at all, or sent on a
   * channel the link is discarding -- and one total cannot tell them apart.
   */
  pointerMovesSent?: number;
  pointerMovesMirrored?: number;
  /** Pointer move calls accepted/rejected before a channel send is attempted. */
  pointerMoveCalls?: number;
  pointerMoveGateRejected?: number;
  pointerMoveChannelUnavailable?: number;
  pointerMoveBackpressureDrops?: number;
  pointerMoveSendFailures?: number;
  lastAcknowledgedInputSequence?: number;
  durationMs?: number;
  connectTimings?: RemoteDesktopConnectTimings;
  reconnectCount?: number;
  capabilityVersion?: string;
  /**
   * The last control command that was refused, with a monotonic id so the UI
   * re-shows the same reason when it happens again. Set by the worker's
   * rejection frame, and by this client when it declines to send at all —
   * either way the operator gets told instead of watching a click vanish.
   */
  controlRejection?: {
    id: number;
    kind: RemoteDesktopControlKind;
    reason: RemoteDesktopControlRejection;
    displayId?: string;
  };
  /** Latest passive remote clipboard push from the controlled worker. */
  remoteClipboardUpdate?: {
    id: number;
    text: string;
    inputEpoch?: number;
    connectionGeneration?: number;
  };
}

export interface RemoteDesktopClientHooks {
  onSnapshot(snapshot: RemoteDesktopSnapshot): void;
  /** The exact signaling bridge observed an authenticated replacement daemon. */
  onDaemonReconnected?(): void;
}

export interface RemoteDesktopClientDependencies {
  accountUserId?: string | null;
  createPeer?: (configuration: RTCConfiguration) => RTCPeerConnection;
  createSocket?: (url: string) => WebSocket;
  fetchTicket?: (serverId: string, signal: AbortSignal) => Promise<string>;
  now?: () => number;
  isDocumentVisible?: () => boolean;
  requestAnimationFrame?: (callback: FrameRequestCallback) => number;
  cancelAnimationFrame?: (handle: number) => void;
  /** Anonymous guest bootstrap proof. It is sent as the bounded first WebSocket
   * frame and cleared from this dependency object immediately afterwards. */
  guestBootstrapProof?: RemoteDesktopBootstrapProof;
  /** Where "VP8/VP9 decoded too slowly here" is remembered. Defaults to localStorage;
   *  null disables the fallback. */
  decodeFallbackStore?: DecodeFallbackStore | null;
}

function isOpen(channel: RTCDataChannel | null): channel is RTCDataChannel {
  return channel?.readyState === 'open';
}

function applyLowLatencyReceiverHints(
  receiver: RTCRtpReceiver | null | undefined,
  kind: 'video' | 'audio' = 'video',
): void {
  if (!receiver) return;
  const hintTarget = receiver as unknown as {
    jitterBufferTarget?: number | null;
    playoutDelayHint?: number | null;
  };
  if (kind === 'video') {
    try {
      hintTarget.jitterBufferTarget = 0;
    } catch { /* unsupported browser or read-only */ }
  }
  try {
    hintTarget.playoutDelayHint = 0;
  } catch { /* unsupported browser or read-only */ }
}

/**
 * Isolate each track into its own single-track MediaStream so `<video muted>` never shares
 * a combined worker stream that contains (or later gains) an audio track.
 */
function createSingleTrackMediaStream(
  track: MediaStreamTrack,
  fallbackStream: MediaStream | undefined,
): MediaStream | null {
  if (typeof MediaStream === 'function') {
    try {
      return new MediaStream([track]);
    } catch {
      // jsdom / unit tests may supply plain-object mock tracks rejected by native MediaStream().
    }
  }
  return fallbackStream ?? null;
}

function shallowRecordEqual(a: object, b: object): boolean {
  if (a === b) return true;
  const keysA = Object.keys(a) as Array<keyof typeof a>;
  const keysB = Object.keys(b) as Array<keyof typeof b>;
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function snapshotPatchChanged(
  current: RemoteDesktopSnapshot,
  patch: Partial<RemoteDesktopSnapshot>,
): boolean {
  for (const key of Object.keys(patch) as Array<keyof RemoteDesktopSnapshot>) {
    const nextVal = patch[key];
    const curVal = current[key];
    if (Object.is(curVal, nextVal)) continue;
    if ((key === 'quality' || key === 'traffic')
      && typeof curVal === 'object' && curVal !== null
      && typeof nextVal === 'object' && nextVal !== null
      && shallowRecordEqual(curVal, nextVal)) {
      continue;
    }
    return true;
  }
  return false;
}

function randomRequestId(): string {
  return crypto.randomUUID();
}

function defaultSocketUrl(serverId: string, ticket: string): string {
  const base = getApiBaseUrl().replace(/^http/, 'ws').replace(/\/$/, '');
  const query = new URLSearchParams({
    [REMOTE_DESKTOP_SERVER_ID_QUERY]: serverId,
    ticket,
  });
  return `${base}${REMOTE_DESKTOP_SIGNALING_PATH}?${query.toString()}`;
}

function defaultGuestSocketUrl(serverId: string): string {
  const base = getApiBaseUrl().replace(/^http/, 'ws').replace(/\/$/, '');
  const query = new URLSearchParams({ [REMOTE_DESKTOP_SERVER_ID_QUERY]: serverId });
  return `${base}${REMOTE_DESKTOP_SIGNALING_PATH}?${query.toString()}`;
}

async function defaultFetchTicket(serverId: string, signal: AbortSignal, explicitAccountUserId?: string | null): Promise<string> {
  const accountUserId = explicitAccountUserId !== undefined
    ? explicitAccountUserId
    : (getControlledNodeAccountUserId(serverId) ?? getServerAccountUserId(serverId));
  const result = await apiFetch<{ ticket: string }>('/api/auth/ws-ticket', {
    method: 'POST',
    body: JSON.stringify({ serverId }),
    signal,
    ...(accountUserId !== undefined ? { accountUserId } : {}),
  });
  if (!result || typeof result.ticket !== 'string' || result.ticket.length === 0) {
    throw new Error('remote_desktop_invalid_ticket');
  }
  return result.ticket;
}

const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true });

function decodeDataChannelPayload(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (value instanceof ArrayBuffer || Object.prototype.toString.call(value) === '[object ArrayBuffer]') {
    try {
      return strictUtf8Decoder.decode(value as ArrayBuffer);
    } catch {
      return null;
    }
  }
  if (ArrayBuffer.isView(value)) {
    try {
      return strictUtf8Decoder.decode(value);
    } catch {
      return null;
    }
  }
  if (typeof Blob !== 'undefined' && value instanceof Blob) return null;
  return null;
}

export function prioritizeH264ReceiveCodecs(
  codecs: readonly RTCRtpCodec[],
  options: { dropVp8Vp9?: boolean } = {},
): RTCRtpCodec[] | null {
  const h264 = codecs.filter((codec) => codec.mimeType.toLowerCase() === 'video/h264');
  if (h264.length === 0) return null;
  const rest = codecs.filter((codec) => codec.mimeType.toLowerCase() !== 'video/h264');
  return [
    ...h264,
    // After a session found VP8/VP9 too slow to decode here, leave them out of the
    // offer so the node can only answer H.264 (see remote-desktop-decode-fallback.ts).
    ...(options.dropVp8Vp9 ? rest.filter((codec) => !isRawVideoCodecMime(codec.mimeType)) : rest),
  ];
}

export function applyH264ReceiveCodecPreference(
  transceiver: RTCRtpTransceiver,
  codecs: readonly RTCRtpCodec[],
  options: { dropVp8Vp9?: boolean } = {},
): void {
  const preferred = prioritizeH264ReceiveCodecs(codecs, options);
  if (!preferred || typeof transceiver.setCodecPreferences !== 'function') return;
  try {
    transceiver.setCodecPreferences(preferred);
  } catch {
    // A browser with an incomplete codec-preference implementation can still
    // negotiate H.264 from its default offer because the worker only advertises
    // H.264. Do not turn that recoverable compatibility gap into protocol_error.
  }
}

export function prioritizeOpusStereoReceiveCodecs(
  codecs: readonly RTCRtpCodec[],
): RTCRtpCodec[] | null {
  const opus = codecs.filter((codec) => codec.mimeType.toLowerCase() === 'audio/opus');
  if (opus.length === 0) return null;
  const stereoOpus = opus.filter((codec) => !codec.sdpFmtpLine || codec.sdpFmtpLine.includes('stereo=1'));
  const otherOpus = opus.filter((codec) => codec.sdpFmtpLine && !codec.sdpFmtpLine.includes('stereo=1'));
  const rest = codecs.filter((codec) => codec.mimeType.toLowerCase() !== 'audio/opus');
  return [...stereoOpus, ...otherOpus, ...rest];
}

export function applyOpusStereoReceiveCodecPreference(
  transceiver: RTCRtpTransceiver,
  codecs: readonly RTCRtpCodec[],
): void {
  const preferred = prioritizeOpusStereoReceiveCodecs(codecs);
  if (!preferred || typeof transceiver.setCodecPreferences !== 'function') return;
  try {
    transceiver.setCodecPreferences(preferred);
  } catch {
    // Best-effort: browsers without audio codec preference support still offer default Opus.
  }
}

/**
 * RFC 7587 §6.1 treats omitted `stereo` as `stereo=0` (mono). Chromium's default
 * recvonly offer only emits `minptime=10;useinbandfec=1`, which causes libwebrtc's
 * Opus encoder to pick 1 channel. Explicitly advertise `stereo=1` on Opus payload
 * fmtp lines inside the `m=audio` section while leaving video/other codecs intact.
 */
export function mungeOpusStereoOfferSdp(sdp: string): string {
  if (!sdp || typeof sdp !== 'string') return sdp;
  const lineEnding = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(/\r?\n/);

  let inAudioSection = false;
  const audioOpusPts = new Set<string>();
  for (const line of lines) {
    if (line.startsWith('m=')) {
      inAudioSection = line.startsWith('m=audio ');
      continue;
    }
    if (!inAudioSection) continue;
    const match = /^a=rtpmap:(\d+)\s+opus\/48000(?:\/\d+)?\s*$/i.exec(line);
    if (match) {
      audioOpusPts.add(match[1]!);
    }
  }
  if (audioOpusPts.size === 0) return sdp;

  const updatedPts = new Set<string>();
  const firstPass: string[] = [];
  inAudioSection = false;
  for (const line of lines) {
    if (line.startsWith('m=')) {
      inAudioSection = line.startsWith('m=audio ');
      firstPass.push(line);
      continue;
    }
    if (inAudioSection) {
      const fmtpMatch = /^a=fmtp:(\d+)\s*(.*)$/.exec(line);
      if (fmtpMatch && audioOpusPts.has(fmtpMatch[1]!)) {
        const pt = fmtpMatch[1]!;
        const rawParams = fmtpMatch[2]!.trim();
        updatedPts.add(pt);
        if (!rawParams) {
          firstPass.push(`a=fmtp:${pt} stereo=1`);
        } else if (/(?:^|;)\s*stereo=\d+/i.test(rawParams)) {
          const replaced = rawParams.replace(/(^|;)\s*stereo=\d+/i, '$1stereo=1');
          firstPass.push(`a=fmtp:${pt} ${replaced}`);
        } else {
          const sep = rawParams.endsWith(';') ? '' : ';';
          firstPass.push(`a=fmtp:${pt} ${rawParams}${sep}stereo=1`);
        }
        continue;
      }
    }
    firstPass.push(line);
  }

  // If any Opus payload had no a=fmtp line at all in m=audio, add one right after a=rtpmap.
  if (updatedPts.size === audioOpusPts.size) {
    return firstPass.join(lineEnding);
  }
  const secondPass: string[] = [];
  inAudioSection = false;
  for (const line of firstPass) {
    secondPass.push(line);
    if (line.startsWith('m=')) {
      inAudioSection = line.startsWith('m=audio ');
      continue;
    }
    if (!inAudioSection) continue;
    const match = /^a=rtpmap:(\d+)\s+opus\/48000(?:\/\d+)?\s*$/i.exec(line);
    if (match && !updatedPts.has(match[1]!)) {
      secondPass.push(`a=fmtp:${match[1]!} stereo=1`);
      updatedPts.add(match[1]!);
    }
  }
  return secondPass.join(lineEnding);
}

export function isRemoteDesktopKeyAllowed(
  code: string,
  modifiers: { control: boolean; alt: boolean },
): boolean {
  if (!/^(?:Key[A-Z]|Digit[0-9]|F(?:[1-9]|1[0-2])|Numpad(?:[0-9]|Add|Subtract|Multiply|Divide|Decimal|Enter)|Arrow(?:Up|Down|Left|Right)|Backspace|Tab|Enter|Escape|Space|Delete|Insert|Home|End|PageUp|PageDown|ShiftLeft|ShiftRight|ControlLeft|ControlRight|AltLeft|AltRight|MetaLeft|MetaRight|CapsLock|NumLock|ScrollLock|Semicolon|Equal|Comma|Minus|Period|Slash|Backquote|BracketLeft|Backslash|BracketRight|Quote)$/.test(code)) {
    return false;
  }
  // Windows secure attention is never synthesized. The native worker repeats
  // this denial even if a malicious browser bypasses this client check.
  return !(code === 'Delete' && modifiers.control && modifiers.alt);
}

export function chunkRemoteDesktopText(value: string): string[] | null {
  const encoder = new TextEncoder();
  if (!value) return null;
  const chunks: string[] = [];
  let chunk = '';
  let bytes = 0;
  let codeUnits = 0;
  for (const symbol of value) {
    const symbolBytes = encoder.encode(symbol).byteLength;
    if (chunk && (bytes + symbolBytes > REMOTE_DESKTOP_LIMITS.TEXT_BYTES
      || codeUnits + symbol.length > REMOTE_DESKTOP_LIMITS.TEXT_CODE_UNITS)) {
      chunks.push(chunk);
      chunk = '';
      bytes = 0;
      codeUnits = 0;
    }
    chunk += symbol;
    bytes += symbolBytes;
    codeUnits += symbol.length;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

function chunkClipboardPasteText(value: string): string[] | null {
  if (!value) return null;
  const encoder = new TextEncoder();
  const chunks: string[] = [];
  let chunk = '';
  let bytes = 0;
  for (const symbol of value) {
    const symbolBytes = encoder.encode(symbol).byteLength;
    if (chunk && bytes + symbolBytes > REMOTE_DESKTOP_LIMITS.PASTE_TEXT_CHUNK_BYTES) {
      chunks.push(chunk);
      chunk = '';
      bytes = 0;
    }
    chunk += symbol;
    bytes += symbolBytes;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

class RemoteDesktopSignalingSocket {
  private socket: WebSocket | null = null;
  private ticketAbort: AbortController | null = null;
  private readonly guest: boolean;

  constructor(private readonly deps: RemoteDesktopClientDependencies) {
    this.guest = deps.guestBootstrapProof !== undefined;
  }

  async connect(
    serverId: string,
    onMessage: (value: unknown) => void,
    onClose: () => void,
    onDaemonReconnected?: () => void,
    resume = false,
  ): Promise<void> {
    const abort = new AbortController();
    this.ticketAbort = abort;
    const guestBootstrapProof = resume ? undefined : this.deps.guestBootstrapProof;
    const fetchTicket = this.deps.fetchTicket ?? ((sid: string, sig: AbortSignal) => defaultFetchTicket(sid, sig, this.deps.accountUserId));
    let ticket = '';
    if (!this.guest) {
      if (resume) {
        ticket = await new Promise<string>((resolve, reject) => {
          const timer = setTimeout(() => {
            abort.abort();
            reject(new Error('remote_desktop_ticket_timeout'));
          }, REMOTE_DESKTOP_LIMITS.SIGNALING_RECONNECT_ATTEMPT_TIMEOUT_MS);
          void fetchTicket(serverId, abort.signal).then(
            (value) => { clearTimeout(timer); resolve(value); },
            (error: unknown) => { clearTimeout(timer); reject(error); },
          );
        });
      } else {
        ticket = await fetchTicket(serverId, abort.signal);
      }
    }
    const socketUrl = this.guest
      ? defaultGuestSocketUrl(serverId)
      : defaultSocketUrl(serverId, ticket);
    if (abort.signal.aborted) throw new Error('remote_desktop_canceled');
    const socket = (this.deps.createSocket ?? ((url) => new WebSocket(url)))(socketUrl);
    this.socket = socket;
    socket.binaryType = 'arraybuffer';
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        socket.removeEventListener('open', opened);
        socket.removeEventListener('error', failed);
        socket.removeEventListener('close', closed);
        socket.removeEventListener('message', redeemed);
      };
      const succeed = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const timer = setTimeout(() => {
        socket.close(4000, 'remote_desktop_open_timeout');
        fail(new Error('remote_desktop_open_timeout'));
      }, resume
        ? REMOTE_DESKTOP_LIMITS.SIGNALING_RECONNECT_ATTEMPT_TIMEOUT_MS
        : START_TIMEOUT_MS);
      const redeemed = (event: MessageEvent) => {
        if (typeof event.data !== 'string') {
          socket.close(4000, 'remote_desktop_bootstrap_failed');
          fail(new Error('remote_desktop_bootstrap_failed'));
          return;
        }
        let value: unknown;
        try { value = JSON.parse(event.data); } catch {
          socket.close(4000, 'remote_desktop_bootstrap_failed');
          fail(new Error('remote_desktop_bootstrap_failed'));
          return;
        }
        const parsed = validateRemoteDesktopServerMessage(value);
        if (!parsed.ok || parsed.value.type !== REMOTE_DESKTOP_MSG.BOOTSTRAP_REDEEMED) {
          socket.close(4000, 'remote_desktop_bootstrap_failed');
          fail(new Error('remote_desktop_bootstrap_failed'));
          return;
        }
        succeed();
      };
      const opened = () => {
        if (guestBootstrapProof) {
          try {
            socket.send(JSON.stringify(guestBootstrapProof));
            this.deps.guestBootstrapProof = undefined;
            socket.addEventListener('message', redeemed);
          } catch {
            socket.close(4000, 'remote_desktop_bootstrap_failed');
            fail(new Error('remote_desktop_bootstrap_failed'));
            return;
          }
          return;
        }
        succeed();
      };
      const failed = () => {
        fail(new Error('remote_desktop_socket_failed'));
      };
      const closed = () => fail(new Error('remote_desktop_socket_failed'));
      socket.addEventListener('open', opened, { once: true });
      socket.addEventListener('error', failed, { once: true });
      socket.addEventListener('close', closed, { once: true });
    });
    socket.addEventListener('message', (event) => {
      if (this.socket !== socket || typeof event.data !== 'string') return;
      try {
        const value = JSON.parse(event.data) as unknown;
        if (value && typeof value === 'object' && !Array.isArray(value)
          && (value as { type?: unknown }).type === DAEMON_MSG.RECONNECTED) {
          onDaemonReconnected?.();
          return;
        }
        onMessage(value);
      } catch { /* strict parser below */ }
    });
    socket.addEventListener('close', () => {
      if (this.socket !== socket) return;
      this.socket = null;
      onClose();
    });
  }

  send(message: object): boolean {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return false;
    const encoded = JSON.stringify(message);
    if (new TextEncoder().encode(encoded).byteLength > REMOTE_DESKTOP_LIMITS.SDP_BYTES) return false;
    this.socket.send(encoded);
    return true;
  }

  isOpen(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  close(): void {
    this.ticketAbort?.abort();
    this.ticketAbort = null;
    const socket = this.socket;
    this.socket = null;
    socket?.close(1000, 'remote_desktop_client_closed');
  }
}

export const REMOTE_DESKTOP_CLIENT_ERROR = {
  WEBRTC_UNAVAILABLE: 'webrtc_unavailable',
} as const;

export function isRemoteDesktopWebRtcSupported(): boolean {
  return typeof RTCPeerConnection === 'function';
}

const rtpCapabilitiesCache = new WeakMap<
  (kind: string) => RTCRtpCapabilities | null,
  { video?: RTCRtpCapabilities | null; audio?: RTCRtpCapabilities | null }
>();

function getCachedRtpReceiverCapabilities(kind: 'video' | 'audio'): RTCRtpCapabilities | null {
  try {
    if (typeof RTCRtpReceiver === 'undefined') return null;
    const getter = RTCRtpReceiver.getCapabilities;
    if (typeof getter !== 'function') return null;
    let entry = rtpCapabilitiesCache.get(getter);
    if (!entry) {
      entry = {};
      rtpCapabilitiesCache.set(getter, entry);
    }
    if (!(kind in entry)) {
      entry[kind] = getter.call(RTCRtpReceiver, kind) ?? null;
    }
    return entry[kind] ?? null;
  } catch {
    return null;
  }
}

function prewarmRtpReceiverCapabilities(): void {
  getCachedRtpReceiverCapabilities('video');
  getCachedRtpReceiverCapabilities('audio');
}

/** Browser-side direct-first WebRTC session. Media/input never use application HTTP/WS. */
export class RemoteDesktopClient {
  private readonly signaling: RemoteDesktopSignalingSocket;
  private readonly pendingRemoteCandidates = new PendingWebRtcCandidates<RTCIceCandidateInit>();
  /** Candidate keys are tracked so only known stale/duplicate relay frames recover. */
  private readonly pendingRemoteCandidateKeys = new Set<string>();
  private readonly appliedRemoteCandidateKeys = new Set<string>();
  private readonly retiredRemoteCandidateKeys = new Set<string>();
  private peer: RTCPeerConnection | null = null;
  /** The grant this session was authorized with, replayed on a worker handover. */
  private authorized: Extract<RemoteDesktopServerMessage, { type: typeof REMOTE_DESKTOP_MSG.AUTHORIZED }> | null = null;
  /** What this viewer wants; re-sent to every (re)connected capable worker. */
  private desiredQualityPreference: RemoteDesktopQualityPreference | null = null;
  /** The preference the current worker session already has. */
  private sentQualityPreferenceKey: string | null = null;
  /** A worker refusal suppresses automatic STATUS-triggered re-sends until the user chooses again. */
  private rejectedQualityPreferenceKey: string | null = null;
  /**
   * Latency guard: an extra, temporary bitrate ceiling the browser applies on
   * top of the viewer's own choice when the stream shows up late (round trip
   * or playback buffering), and relaxes once it is healthy again. Covers the
   * case congestion control misses: bandwidth looks fine, delivery is slow.
   */
  private latencyGuardEnabled = false;
  private latencyGuardCapBps: number | null = null;
  private latencyBadStreak = 0;
  /** Lowest round trip seen on this path; lateness is measured above it. */
  private latencyBaselineRttMs: number | null = null;
  private latencyGoodStreak = 0;
  private previousJitterBuffer: { delay: number; emitted: number } | null = null;
  private previousPlaybackStats: {
    freezeCount?: number;
    framesDropped?: number;
    framesDecoded?: number;
    totalDecodeTimeSeconds?: number;
  } | null = null;
  private renegotiating = false;
  /** Keep the last decoded frame visible while a new Windows session takes over. */
  private seamlessHandover = false;
  private controlChannel: RTCDataChannel | null = null;
  private keyboardChannel: RTCDataChannel | null = null;
  private pointerChannel: RTCDataChannel | null = null;
  private requestId: string | null = null;
  private pendingModeRequest: RemoteDesktopAccessMode | null = null;
  private sessionId: string | null = null;
  private capability: string | null = null;
  private daemonGeneration = 0;
  private expiresAt = 0;
  private startedAt = 0;
  private stopped = false;
  private startTimer: ReturnType<typeof setTimeout> | null = null;
  private sequence = 0;
  private pointerFrame: number | null = null;
  private pointerFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private pointerBackpressureWaiting = false;
  private nextPointerRetryAt = Number.NEGATIVE_INFINITY;
  private pointerRetryBackoffMs = POINTER_RELIABLE_SYNC_INTERVAL_MS;
  private localIceCandidates = 0;
  private remoteIceCandidates = 0;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private lastStatsPollAt = Number.NEGATIVE_INFINITY;
  private lastStatsPollVisible = true;
  private visibilityListenerCleanup: (() => void) | null = null;
  private dataKeepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private statsInFlight = false;
  private iceRestartCount = 0;
  private iceRestartInFlight = false;
  private pendingIceRestart = false;
  private offerInFlight = false;
  private activeOfferId = 0;
  private activeRenegotiateId = 0;
  private signalingEpoch = 0;
  private negotiationSignalingEpoch: number | null = null;
  private reconcilingSignalingResume = false;
  private peerBaseConfig: RTCConfiguration | null = null;
  private disconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private signalingReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private signalingReconnectAttempts = 0;
  private signalingReconnectInFlight = false;
  private signalingStableState: RemoteDesktopState | null = null;
  private signalingDisconnectedAt: number | null = null;
  private awaitingAnswer = false;
  private previousInboundStats: { bytes: number; timestamp: number } | null = null;
  private lastMediaBytesReceived: number | null = null;
  private lastMediaStreamId: string | null = null;
  private mediaBaselineBytesReceived = 0;
  private mediaBaselineStreamId: string | null = null;
  private lastMediaProgressAt: number | null = null;
  /** Media that never started is a different failure from media that stopped. */
  private mediaStarted = false;
  private firstMediaWaitStartedAt: number | null = null;
  private aggregateBytesReceived = 0;
  private readonly trafficCounter = new RemoteDesktopTrafficCounter();
  private trafficPeer: RTCPeerConnection | null = null;
  private pendingInputAckSequence: number | null = null;
  private inputAckTimer: ReturnType<typeof setTimeout> | null = null;
  private layoutTransitionTimer: ReturnType<typeof setTimeout> | null = null;
  private layoutTransitionSnapshot: {
    state: RemoteDesktopState;
    presentedLayoutRevision: number;
    presentedDisplayId: string | null;
    pendingPresentedFrame: {
      layoutRevision: number;
      displayId: string;
      displayWidth: number;
      displayHeight: number;
    } | null;
    lastPresentedFrame: {
      width: number;
      height: number;
      streamGeneration: number;
    } | null;
    workerInputEnabled: boolean;
    mediaStarted: boolean;
    firstMediaWaitStartedAt: number | null;
    lastMediaProgressAt: number | null;
    mediaBaselineBytesReceived: number;
    mediaBaselineStreamId: string | null;
  } | null = null;
  private channelsReady = false;
  private workerInputEnabled = false;
  private presentedLayoutRevision = 0;
  private presentedDisplayId: string | null = null;
  private lastPresentedFrame: {
    width: number;
    height: number;
    streamGeneration: number;
  } | null = null;
  private pendingPresentedFrame: {
    layoutRevision: number;
    displayId: string;
    displayWidth: number;
    displayHeight: number;
  } | null = null;
  private pendingPointerMove: { x: number; y: number } | null = null;
  private lastReliablePointerSyncAt = Number.NEGATIVE_INFINITY;
  private lastPointerFlushAt = Number.NEGATIVE_INFINITY;
  private pointerMovesSent = 0;
  private pointerMovesMirrored = 0;
  private pointerMoveCalls = 0;
  private pointerMoveGateRejected = 0;
  private pointerMoveChannelUnavailable = 0;
  private pointerMoveBackpressureDrops = 0;
  private pointerMoveSendFailures = 0;
  private pressedCodes = new Set<string>();
  /** Keys pressed while Meta was held; browsers may swallow their keyup. */
  private pressedWhileMeta = new Map<string, string>();
  /**
   * Modifiers the operator is still holding that a translated shortcut or a
   * paste lifted on the remote (see tapChords and text). One goes back down
   * just before the next ordinary key or button press needs it, and its
   * physical release has nothing left to do. Never restored eagerly: an Alt
   * pressed and released with nothing in between opens the menu bar on
   * Windows.
   */
  private liftedModifiers = new Set<string>();
  private pressedButtons = new Set<string>();
  /** Throttle for the next held-input declaration after a key or button changed. */
  private heldInputSettleTimer: ReturnType<typeof setTimeout> | null = null;
  /** Re-declares what is held while anything is, so a legitimate long hold survives. */
  private heldInputRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingClipboardRequests = new Map<string, {
    resolve(value: string | null): void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private pendingPaste: {
    id: string;
    text: string;
    finalSequence: number;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private controlRejectionId = 0;
  private clipboardUpdateId = 0;
  private desiredClipboardSyncEnabled: boolean | null = null;
  private sentClipboardSyncKey: string | null = null;
  private sentClipboardChannel: RTCDataChannel | null = null;
  private desiredAudioEnabled: boolean | null = null;
  private sentAudioEnabledKey: string | null = null;
  private sentAudioChannel: RTCDataChannel | null = null;
  private streamGeneration = 0;
  private diagnosticTrackCleanup: (() => void) | null = null;
  private audioTrackCleanup: (() => void) | null = null;
  private connectTimings: RemoteDesktopConnectTimings = {};
  private snapshot: RemoteDesktopSnapshot = {
    state: REMOTE_DESKTOP_STATE.AUTHORIZING,
    mode: REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
    inputEpoch: 0,
    inputEnabled: false,
    unlockEnabled: false,
    displays: [],
    layoutRevision: 1,
    stream: null,
    audioStream: null,
    audioEnabled: false,
    streamGeneration: 0,
    durationMs: 0,
    reconnectCount: 0,
    capabilityVersion: REMOTE_DESKTOP_CAPABILITY,
  };

  constructor(
    private readonly serverId: string,
    private readonly hooks: RemoteDesktopClientHooks,
    private readonly deps: RemoteDesktopClientDependencies = {},
  ) {
    this.signaling = new RemoteDesktopSignalingSocket(deps);
  }

  current(): Readonly<RemoteDesktopSnapshot> {
    return this.snapshot;
  }

  private recordBrowserDiagnostic(event: RemoteDesktopBrowserDiagnosticInput): void {
    recordRemoteDesktopBrowserDiagnostic(this.serverId, {
      ...this.connectTimings,
      ...event,
    });
  }

  private recordConnectStage(stage: keyof RemoteDesktopConnectTimings, publishSnapshot = false): void {
    if (this.connectTimings[stage] !== undefined) return;
    const elapsedMs = Math.max(0, (this.deps.now?.() ?? Date.now()) - this.startedAt);
    this.connectTimings[stage] = elapsedMs;
    if (publishSnapshot) {
      this.publish({ connectTimings: { ...this.connectTimings } });
    }
  }

  async start(reconnectAttempt = 0): Promise<void> {
    if (this.requestId || this.stopped) throw new Error('remote_desktop_already_started');
    if (!this.deps.createPeer && !isRemoteDesktopWebRtcSupported()) {
      this.startedAt = this.deps.now?.() ?? Date.now();
      this.fail(REMOTE_DESKTOP_CLIENT_ERROR.WEBRTC_UNAVAILABLE, false);
      return;
    }
    this.startedAt = this.deps.now?.() ?? Date.now();
    this.connectTimings = {};
    this.publish({ state: REMOTE_DESKTOP_STATE.AUTHORIZING, durationMs: 0, connectTimings: {} });
    const connectPromise = this.signaling.connect(
      this.serverId,
      (value) => {
        void this.handleServer(value).catch(() => {
          this.fail(REMOTE_DESKTOP_TERMINAL_REASON.PROTOCOL_ERROR);
        });
      },
      () => this.handleSignalingClose(),
      this.hooks.onDaemonReconnected,
    );
    // Warm receiver codec capability cache in parallel with ticket/WebSocket setup.
    prewarmRtpReceiverCapabilities();
    await connectPromise;
    if (this.stopped) return;
    this.recordConnectStage('wsConnectedMs');
    const requestId = randomRequestId();
    this.requestId = requestId;
    if (!this.signaling.send({
      type: REMOTE_DESKTOP_MSG.START,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      requestId,
      ...(reconnectAttempt > 0 ? { reconnectAttempt } : {}),
    })) {
      this.fail(REMOTE_DESKTOP_ERROR.DAEMON_OFFLINE);
      return;
    }
    this.startTimer = setTimeout(() => this.fail(REMOTE_DESKTOP_ERROR.NEGOTIATION_TIMEOUT), START_TIMEOUT_MS);
  }

  setMode(mode: RemoteDesktopAccessMode): void {
    if (!this.sessionId || !this.capability || this.stopped) return;
    this.pendingModeRequest = mode;
    this.publish({ modeError: undefined });
    if (mode === REMOTE_DESKTOP_ACCESS_MODE.VIEW) {
      this.releaseAll();
      this.publish({ inputEnabled: false, unlockEnabled: false });
    }
    const sent = this.signaling.send({
      type: REMOTE_DESKTOP_MSG.MODE_SET,
      requestId: this.requestId,
      sessionId: this.sessionId,
      capability: this.capability,
      mode,
    });
    if (!sent) {
      this.pendingModeRequest = null;
      this.publish({ modeError: REMOTE_DESKTOP_ERROR.DAEMON_OFFLINE });
    }
  }

  selectDisplay(displayId: string): boolean {
    if (!this.snapshot.displays.some((display) => display.id === displayId && display.available)) return false;
    if (displayId === this.snapshot.selectedDisplayId) return true;
    this.releaseAll();
    const sent = this.sendControl({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      ...this.inputBase(),
      kind: REMOTE_DESKTOP_CONTROL_KIND.SELECT_DISPLAY,
      displayId,
    });
    if (sent) this.beginLayoutTransition();
    return sent;
  }

  setDisplayMode(displayId: string, width: number, height: number): boolean {
    const display = this.snapshot.displays.find((candidate) => (
      candidate.id === displayId && candidate.available
    ));
    // Offered by this display if it reported its driver's list; otherwise the
    // common sizes, which is all an older node can be asked for.
    const offered = display?.modes ?? REMOTE_DESKTOP_COMMON_DISPLAY_MODES;
    if (!offered.some((mode) => mode.width === width && mode.height === height)) {
      return false;
    }
    if (!this.snapshot.inputEnabled || !display) {
      // Refused here rather than on the node, but the operator saw the same
      // thing — a click that changed nothing — so answer it the same way.
      this.publishControlRejection(
        REMOTE_DESKTOP_CONTROL_KIND.SET_DISPLAY_MODE,
        display
          ? REMOTE_DESKTOP_CONTROL_REJECTION.NOT_PERMITTED
          : REMOTE_DESKTOP_CONTROL_REJECTION.DISPLAY_UNAVAILABLE,
        displayId,
      );
      return false;
    }
    if (display.width === width && display.height === height) return true;
    this.releaseAll();
    const sent = this.sendControl({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      ...this.inputBase(),
      kind: REMOTE_DESKTOP_CONTROL_KIND.SET_DISPLAY_MODE,
      displayId,
      width,
      height,
    });
    if (sent) {
      this.beginLayoutTransition();
    }
    return sent;
  }

  setDisplayScale(displayId: string, dpiScalePercent: number): boolean {
    const display = this.snapshot.displays.find((candidate) => (
      candidate.id === displayId && candidate.available
    ));
    if (!REMOTE_DESKTOP_DPI_SCALE_PERCENTS.includes(
      dpiScalePercent as typeof REMOTE_DESKTOP_DPI_SCALE_PERCENTS[number],
    )) return false;
    if (!this.snapshot.inputEnabled || !display) {
      this.publishControlRejection(
        REMOTE_DESKTOP_CONTROL_KIND.SET_DISPLAY_SCALE,
        display
          ? REMOTE_DESKTOP_CONTROL_REJECTION.NOT_PERMITTED
          : REMOTE_DESKTOP_CONTROL_REJECTION.DISPLAY_UNAVAILABLE,
        displayId,
      );
      return false;
    }
    if (Math.round(display.dpiScale * 100) === dpiScalePercent) return true;
    this.releaseAll();
    const sent = this.sendControl({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      ...this.inputBase(),
      kind: REMOTE_DESKTOP_CONTROL_KIND.SET_DISPLAY_SCALE,
      displayId,
      dpiScalePercent,
    });
    if (sent) this.beginLayoutTransition();
    return sent;
  }

  /**
   * This viewer's quality preference (resolution / frame-rate / bitrate caps
   * and priority). Remembered and (re)sent to every capable worker session;
   * never sent to a worker that did not advertise support.
   */
  setQualityPreference(
    preference: RemoteDesktopQualityPreference,
    options: { latencyGuard?: boolean } = {},
  ): boolean {
    if (!isRemoteDesktopQualityPreference(preference)) return false;
    this.desiredQualityPreference = normalizeRemoteDesktopQualityPreference(preference);
    // An explicit user choice is a new attempt, even when it repeats the same
    // preset that the worker refused previously.
    this.rejectedQualityPreferenceKey = null;
    this.sentQualityPreferenceKey = null;
    this.latencyGuardEnabled = options.latencyGuard !== false;
    if (!this.latencyGuardEnabled) this.resetLatencyGuard();
    this.flushQualityPreference();
    return true;
  }

  private resetLatencyGuard(): void {
    this.latencyGuardCapBps = null;
    this.latencyBaselineRttMs = null;
    this.latencyBadStreak = 0;
    this.latencyGoodStreak = 0;
  }

  /** The viewer's preference with the latency guard's ceiling folded in. */
  private effectiveQualityPreference(): RemoteDesktopQualityPreference | null {
    const preference = this.desiredQualityPreference;
    if (!preference) return null;
    // Every named preset carries an explicit bitrate floor. Latency samples
    // must not silently lower that floor; the native ladder reports an
    // explicit cannot-satisfy result when the transport cap is below it.
    if (preference.maxBitrateBps > 0) {
      return preference;
    }
    const guard = this.latencyGuardCapBps;
    if (guard === null) return preference;
    const own = preference.maxBitrateBps;
    return { ...preference, maxBitrateBps: own > 0 ? Math.min(own, guard) : guard };
  }

  private wireQualityPreference(
    preference: RemoteDesktopQualityPreference,
  ): RemoteDesktopQualityPreference {
    return adaptRemoteDesktopQualityPreference(preference, {
      qualityUltra: this.snapshot.qualityUltraSupported,
      qualityFpsUncapped: this.snapshot.qualityFpsUncappedSupported,
    });
  }

  /**
   * One stats sample: step the guard ceiling down after sustained lateness or
   * playback distress, and back up after a sustained healthy stretch.
   */
  private observeLatency(sample: {
    rttMs?: number;
    jitterBufferMs?: number;
    bitrateBps: number;
    fps: number;
    freezeDelta?: number;
    droppedDelta?: number;
    decodeMsPerFrame?: number;
  }): void {
    if (!this.latencyGuardEnabled || !this.desiredQualityPreference) return;
    if (this.desiredQualityPreference.maxBitrateBps > 0) return;
    const {
      rttMs,
      jitterBufferMs,
      bitrateBps,
      fps,
      freezeDelta,
      droppedDelta,
      decodeMsPerFrame,
    } = sample;
    if (rttMs !== undefined) {
      this.latencyBaselineRttMs = this.latencyBaselineRttMs === null
        ? rttMs
        : Math.min(this.latencyBaselineRttMs, rttMs);
    }
    const isDirectUnlimited = this.desiredQualityPreference.maxFps === 0
      && this.snapshot.route === REMOTE_DESKTOP_ROUTE.DIRECT;
    const rise = rttMs !== undefined && this.latencyBaselineRttMs !== null
      ? rttMs - this.latencyBaselineRttMs
      : undefined;
    if (isDirectUnlimited) {
      const highBitrate = bitrateBps > LATENCY_GUARD.DIRECT_MIN_BPS;
      const dropThreshold = Math.max(
        LATENCY_GUARD.MIN_DROPPED_FRAMES_PER_SAMPLE,
        Math.round(fps * LATENCY_GUARD.DROPPED_RATIO_THRESHOLD),
      );
      const freezeDistress = freezeDelta !== undefined && freezeDelta > 0;
      const dropDistress = droppedDelta !== undefined && droppedDelta >= dropThreshold;
      const decodeBudgetMs = 1_000 / Math.max(fps, LATENCY_GUARD.MIN_ACTIVE_FPS);
      const decodeDistress = decodeMsPerFrame !== undefined && decodeMsPerFrame >= decodeBudgetMs;
      // Only let real freezes/frame drops override an idle-looking FPS (since
      // an active browser freeze drives reported framesPerSecond toward 0).
      if (fps < LATENCY_GUARD.MIN_ACTIVE_FPS && !freezeDistress && !dropDistress) return;
      const bufferDistress = highBitrate
        && jitterBufferMs !== undefined
        && jitterBufferMs >= LATENCY_GUARD.LATE_BUFFER_MS;
      const rttDistress = highBitrate
        && rise !== undefined
        && rise >= LATENCY_GUARD.LATE_RTT_RISE_MS;
      const distressed = bufferDistress || rttDistress || freezeDistress || dropDistress || decodeDistress;
      const healthy = fps >= LATENCY_GUARD.MIN_ACTIVE_FPS
        && !freezeDistress
        && !dropDistress
        && !decodeDistress
        && (jitterBufferMs === undefined || jitterBufferMs < LATENCY_GUARD.HEALTHY_BUFFER_MS)
        && (rise === undefined || rise < LATENCY_GUARD.HEALTHY_RTT_RISE_MS);
      this.latencyBadStreak = distressed ? this.latencyBadStreak + 1 : 0;
      this.latencyGoodStreak = healthy ? this.latencyGoodStreak + 1 : 0;
      let next = this.latencyGuardCapBps;
      if (this.latencyBadStreak >= LATENCY_GUARD.STEP_DOWN_SAMPLES) {
        const observedCap = bitrateBps > 0
          ? Math.min(LATENCY_GUARD.DIRECT_MAX_BPS, bitrateBps)
          : LATENCY_GUARD.DIRECT_MAX_BPS;
        const base = next === null ? observedCap : Math.min(next, observedCap);
        next = Math.max(LATENCY_GUARD.DIRECT_MIN_BPS, Math.round(base * LATENCY_GUARD.STEP_DOWN_FACTOR));
        this.latencyBadStreak = 0;
      } else if (next !== null && this.latencyGoodStreak >= LATENCY_GUARD.STEP_UP_SAMPLES) {
        const raised = Math.round(next * LATENCY_GUARD.STEP_UP_FACTOR);
        next = raised >= LATENCY_GUARD.DIRECT_MAX_BPS ? null : raised;
        this.latencyGoodStreak = 0;
      }
      if (next !== this.latencyGuardCapBps) {
        this.latencyGuardCapBps = next;
        this.flushQualityPreference();
      }
      return;
    }
    // An idle picture is neither late nor healthy evidence.
    if (fps < LATENCY_GUARD.MIN_ACTIVE_FPS) return;
    const late = (rise !== undefined && rise >= LATENCY_GUARD.LATE_RTT_RISE_MS)
      || (jitterBufferMs !== undefined && jitterBufferMs >= LATENCY_GUARD.LATE_BUFFER_MS);
    const healthy = (rise === undefined || rise < LATENCY_GUARD.HEALTHY_RTT_RISE_MS)
      && (jitterBufferMs === undefined || jitterBufferMs < LATENCY_GUARD.HEALTHY_BUFFER_MS);
    this.latencyBadStreak = late ? this.latencyBadStreak + 1 : 0;
    this.latencyGoodStreak = healthy ? this.latencyGoodStreak + 1 : 0;
    let next = this.latencyGuardCapBps;
    if (this.latencyBadStreak >= LATENCY_GUARD.STEP_DOWN_SAMPLES && bitrateBps > 0) {
      const base = next === null ? bitrateBps : Math.min(next, bitrateBps);
      next = Math.max(LATENCY_GUARD.MIN_BPS, Math.round(base * LATENCY_GUARD.STEP_DOWN_FACTOR));
      this.latencyBadStreak = 0;
    } else if (next !== null && this.latencyGoodStreak >= LATENCY_GUARD.STEP_UP_SAMPLES) {
      const raised = Math.round(next * LATENCY_GUARD.STEP_UP_FACTOR);
      next = raised >= LATENCY_GUARD.MAX_BPS ? null : raised;
      this.latencyGoodStreak = 0;
    }
    if (next !== this.latencyGuardCapBps) {
      this.latencyGuardCapBps = next;
      this.flushQualityPreference();
    }
  }

  private flushQualityPreference(): void {
    const effective = this.effectiveQualityPreference();
    if (!effective || !this.snapshot.qualityPreferenceSupported || !isOpen(this.controlChannel)) return;
    const preference = this.wireQualityPreference(effective);
    const key = JSON.stringify(preference);
    if (key === this.sentQualityPreferenceKey || key === this.rejectedQualityPreferenceKey) return;
    if (this.sendControl({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      ...this.inputBase(),
      kind: REMOTE_DESKTOP_CONTROL_KIND.SET_QUALITY_PREFERENCE,
      maxHeight: preference.maxHeight,
      maxFps: preference.maxFps,
      maxBitrateBps: preference.maxBitrateBps,
      priority: preference.priority,
    })) {
      this.sentQualityPreferenceKey = key;
    }
  }

  /**
   * Persist the viewer's bidirectional clipboard sync preference and sync it
   * to the worker whenever control input is active.
   */
  setClipboardSync(enabled: boolean): boolean {
    this.desiredClipboardSyncEnabled = enabled;
    this.sentClipboardSyncKey = null;
    this.sentClipboardChannel = null;
    this.flushClipboardSync();
    return this.snapshot.inputEnabled && isOpen(this.controlChannel);
  }

  private flushClipboardSync(): void {
    if (this.desiredClipboardSyncEnabled === null
      || !this.snapshot.inputEnabled
      || !isOpen(this.controlChannel)) return;
    const channel = this.controlChannel;
    const enabled = this.desiredClipboardSyncEnabled;
    const key = `${this.snapshot.inputEpoch}:${enabled ? 1 : 0}`;
    if (this.sentClipboardChannel === channel && key === this.sentClipboardSyncKey) return;
    if (this.sendControl({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      ...this.inputBase(),
      kind: REMOTE_DESKTOP_CONTROL_KIND.SET_CLIPBOARD_SYNC,
      enabled,
    }, false)) {
      this.sentClipboardChannel = channel;
      this.sentClipboardSyncKey = key;
    }
  }

  /**
   * Request or mute remote desktop system audio on the worker.
   * Works in both `view` and `control` modes and re-syncs across reconnects and channel replacements.
   */
  setAudioEnabled(enabled: boolean): boolean {
    this.desiredAudioEnabled = enabled;
    this.sentAudioEnabledKey = null;
    this.sentAudioChannel = null;
    this.publish({ audioEnabled: enabled });
    this.flushAudioEnabled();
    return isOpen(this.controlChannel);
  }

  private flushAudioEnabled(): void {
    if (this.desiredAudioEnabled === null || !isOpen(this.controlChannel)) return;
    const channel = this.controlChannel;
    const enabled = this.desiredAudioEnabled;
    const key = `${this.sessionId ?? ''}:${this.daemonGeneration}:${this.snapshot.inputEpoch}:${this.snapshot.layoutRevision}:${enabled ? 1 : 0}`;
    if (this.sentAudioChannel === channel && key === this.sentAudioEnabledKey) return;
    if (this.sendControl({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      ...this.inputBase(),
      kind: REMOTE_DESKTOP_CONTROL_KIND.SET_AUDIO,
      enabled,
    }, false)) {
      this.sentAudioChannel = channel;
      this.sentAudioEnabledKey = key;
    }
  }

  /**
   * Ask the node to answer its own sign-in screen with the secret it stores.
   * Auto unlock already tries this, but the sign-in UI can swallow a keystroke,
   * so the operator keeps a way to say "try again" — and gets told when the
   * node refuses instead of watching another click disappear.
   */
  private computeUnlockEnabled(
    mode: RemoteDesktopAccessMode,
    inputEpoch: number,
    inputBlocked?: RemoteDesktopInputBlocked,
  ): boolean {
    return this.channelsReady
      && mode === REMOTE_DESKTOP_ACCESS_MODE.CONTROL
      && inputEpoch > 0
      && inputBlocked !== REMOTE_DESKTOP_INPUT_BLOCKED.NO_CONTROL
      && inputBlocked !== REMOTE_DESKTOP_INPUT_BLOCKED.CHANNELS;
  }

  requestUnlock(): boolean {
    const unlockReady = this.snapshot.unlockEnabled ?? this.snapshot.inputEnabled;
    if (!unlockReady || !this.snapshot.unlockAvailable) {
      this.publishControlRejection(
        REMOTE_DESKTOP_CONTROL_KIND.UNLOCK,
        unlockReady
          ? REMOTE_DESKTOP_CONTROL_REJECTION.UNLOCK_UNAVAILABLE
          : REMOTE_DESKTOP_CONTROL_REJECTION.NOT_PERMITTED,
      );
      return false;
    }
    return this.sendControl({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      ...this.inputBase(),
      kind: REMOTE_DESKTOP_CONTROL_KIND.UNLOCK,
    });
  }

  requestRemoteClipboard(): Promise<string | null> {
    if (!this.canSendInput()) return Promise.resolve(null);
    const requestId = randomRequestId();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingClipboardRequests.delete(requestId);
        resolve(null);
      }, CLIPBOARD_REQUEST_TIMEOUT_MS);
      this.pendingClipboardRequests.set(requestId, { resolve, timer });
      const sent = this.sendControl({
        type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
        ...this.inputBase(),
        kind: REMOTE_DESKTOP_CONTROL_KIND.COPY_SELECTION,
        requestId,
      });
      if (!sent) {
        clearTimeout(timer);
        this.pendingClipboardRequests.delete(requestId);
        resolve(null);
      }
    });
  }

  noteFirstFramePresented(
    frameWidth: number,
    frameHeight: number,
    streamGeneration?: number,
  ): boolean {
    if (this.stopped || !this.requestId) return false;
    if (streamGeneration !== undefined && streamGeneration !== this.streamGeneration) return false;
    if (!Number.isFinite(frameWidth) || frameWidth <= 0 || !Number.isFinite(frameHeight) || frameHeight <= 0) {
      return false;
    }
    this.lastPresentedFrame = {
      width: frameWidth,
      height: frameHeight,
      streamGeneration: this.streamGeneration,
    };
    if (this.connectTimings.firstFrameMs !== undefined) return false;
    this.recordConnectStage('firstFrameMs', true);
    this.recordBrowserDiagnostic({
      type: REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.VIDEO_FRAME,
      videoWidth: frameWidth,
      videoHeight: frameHeight,
    });
    return true;
  }

  /**
   * Called only from HTMLVideoElement.requestVideoFrameCallback. Receiving
   * topology metadata is not enough: the worker accepts input only after the
   * browser has actually presented a compatible decoded frame for that exact
   * display/layout revision.
   */
  acknowledgePresentedFrame(frameWidth: number, frameHeight: number): boolean {
    if (
      !this.stopped
      && Number.isFinite(frameWidth) && frameWidth > 0
      && Number.isFinite(frameHeight) && frameHeight > 0
      && (this.snapshot.layoutRevision === 0 || (!this.channelsReady && this.presentedLayoutRevision === 0))
    ) {
      this.lastPresentedFrame = {
        width: frameWidth,
        height: frameHeight,
        streamGeneration: this.streamGeneration,
      };
    }
    const pending = this.pendingPresentedFrame;
    if (!pending || !this.channelsReady || this.stopped
      || !isRemoteDesktopPresentedFrameCompatible(
        frameWidth,
        frameHeight,
        pending.displayWidth,
        pending.displayHeight,
      )) return false;
    const sent = this.sendControl({
      type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
      ...this.inputBase(),
      kind: REMOTE_DESKTOP_CONTROL_KIND.FRAME_PRESENTED,
      displayId: pending.displayId,
      frameWidth,
      frameHeight,
    });
    if (sent) {
      this.presentedLayoutRevision = pending.layoutRevision;
      this.presentedDisplayId = pending.displayId;
      this.pendingPresentedFrame = null;
      this.noteFirstFramePresented(frameWidth, frameHeight);
    }
    return sent;
  }

  private tryAcknowledgeCachedFrame(allowCached: boolean): void {
    if (!allowCached || !this.pendingPresentedFrame || !this.channelsReady || this.stopped) return;
    if (this.presentedLayoutRevision !== 0) return;
    const cached = this.lastPresentedFrame;
    if (!cached || cached.streamGeneration !== this.streamGeneration) return;
    this.acknowledgePresentedFrame(cached.width, cached.height);
  }

  pointerMove(x: number, y: number): void {
    this.pointerMoveCalls += 1;
    if (!this.canSendInput() || !Number.isFinite(x) || !Number.isFinite(y)) {
      this.pointerMoveGateRejected += 1;
      return;
    }
    this.pendingPointerMove = {
      x: Math.max(0, Math.min(1, x)),
      y: Math.max(0, Math.min(1, y)),
    };
    const now = this.deps.now?.() ?? Date.now();
    if (this.pointerBackpressureWaiting && now < this.nextPointerRetryAt) {
      // Keep coalescing into the single pending slot while bounded backoff or
      // bufferedamountlow awaits congestion relief.
      this.schedulePointerFallback(now);
      return;
    }
    if (this.pointerFrame !== null) {
      // A frame callback that never fires — an occluded or throttled window,
      // a host that batches them away — would otherwise swallow every move
      // after the first. Fall back to sending on the interval the reliable
      // mirror already runs at rather than waiting for a frame that is not
      // coming, and arm a bounded fallback timer in case pointerMove stops.
      if (now - this.lastPointerFlushAt >= POINTER_RELIABLE_SYNC_INTERVAL_MS) {
        const delivered = this.flushPointerMove();
        if (delivered && this.pointerFrame === null && !this.stopped) {
          this.schedulePointerFrame();
        }
      } else {
        this.schedulePointerFallback(now);
      }
      return;
    }
    // Idle leading-edge dispatch: flush the first move immediately (0ms wait)
    // and open a 1-frame coalescing window until a quiet frame elapses.
    this.flushPointerMove();
    if (this.pointerFrame === null && !this.pointerBackpressureWaiting) {
      this.schedulePointerFrame();
    }
  }

  private schedulePointerFrame(): void {
    if (this.pointerFrame !== null || this.stopped) return;
    const request = this.deps.requestAnimationFrame
      ?? ((callback: FrameRequestCallback) => globalThis.requestAnimationFrame(callback));
    this.pointerFrame = request(() => {
      this.pointerFrame = null;
      if (!this.pendingPointerMove || this.stopped) return;
      const delivered = this.flushPointerMove();
      if (delivered && this.pointerFrame === null && !this.stopped) {
        // Hold the next frame's coalescing window after a trailing send so
        // continuous motion stays strictly <= 1 fast-path MOVE per frame.
        this.schedulePointerFrame();
      }
    });
  }

  private clearPointerFallbackTimer(): void {
    if (this.pointerFallbackTimer) {
      clearTimeout(this.pointerFallbackTimer);
      this.pointerFallbackTimer = null;
    }
  }

  private schedulePointerFallback(now: number): void {
    if (!this.pendingPointerMove || this.pointerFallbackTimer !== null || this.stopped) return;
    let delayMs: number;
    if (this.pointerBackpressureWaiting && Number.isFinite(this.nextPointerRetryAt)) {
      delayMs = Math.max(1, this.nextPointerRetryAt - now);
    } else {
      const anchor = Math.max(this.lastReliablePointerSyncAt, this.lastPointerFlushAt);
      const elapsed = Number.isFinite(anchor) ? Math.max(0, now - anchor) : POINTER_RELIABLE_SYNC_INTERVAL_MS;
      delayMs = Math.max(1, POINTER_RELIABLE_SYNC_INTERVAL_MS - elapsed);
    }
    this.pointerFallbackTimer = setTimeout(() => {
      this.pointerFallbackTimer = null;
      if (!this.pendingPointerMove) return;
      if (!this.canSendInput()) {
        this.clearPointerDeliveryState();
        return;
      }
      const delivered = this.flushPointerMove();
      if (delivered && this.pointerFrame === null && !this.stopped) {
        this.schedulePointerFrame();
      }
    }, delayMs);
  }

  private flushPendingPointerBeforeEvent(x?: number, y?: number): void {
    if (x !== undefined && y !== undefined) {
      // Discrete button/wheel events already carry newer pointer coordinates.
      this.pendingPointerMove = null;
      this.pointerBackpressureWaiting = false;
      this.nextPointerRetryAt = Number.NEGATIVE_INFINITY;
      this.pointerRetryBackoffMs = POINTER_RELIABLE_SYNC_INTERVAL_MS;
      this.clearPointerFallbackTimer();
      return;
    }
    if (this.pendingPointerMove) {
      this.flushPointerMove();
    }
  }

  pointerButton(button: 'left' | 'middle' | 'right' | 'back' | 'forward', down: boolean, x?: number, y?: number): boolean {
    if (!this.canSendInput()) return false;
    if (down && !this.restoreLiftedModifiers()) return false;
    this.flushPendingPointerBeforeEvent(x, y);
    const sent = this.sendControl({
      type: REMOTE_DESKTOP_DATA_MSG.POINTER,
      ...this.inputBase(),
      kind: down ? REMOTE_DESKTOP_POINTER_KIND.BUTTON_DOWN : REMOTE_DESKTOP_POINTER_KIND.BUTTON_UP,
      button,
      ...(x === undefined ? {} : { x: Math.max(0, Math.min(1, x)) }),
      ...(y === undefined ? {} : { y: Math.max(0, Math.min(1, y)) }),
    });
    if (sent) {
      if (down) this.pressedButtons.add(button);
      else this.pressedButtons.delete(button);
      this.noteHeldInputChanged();
    }
    return sent;
  }

  /** Complete a click atomically on the worker so Windows can recognize the
   * second half of a double-click even when data-channel scheduling is busy. */
  pointerClick(button: 'left' | 'middle' | 'right' | 'back' | 'forward', x?: number, y?: number): boolean {
    if (!this.canSendInput() || !this.restoreLiftedModifiers()) return false;
    this.flushPendingPointerBeforeEvent(x, y);
    return this.sendControl({
      type: REMOTE_DESKTOP_DATA_MSG.POINTER,
      ...this.inputBase(),
      kind: REMOTE_DESKTOP_POINTER_KIND.BUTTON_CLICK,
      button,
      ...(x === undefined ? {} : { x: Math.max(0, Math.min(1, x)) }),
      ...(y === undefined ? {} : { y: Math.max(0, Math.min(1, y)) }),
    });
  }

  wheel(deltaX: number, deltaY: number, x?: number, y?: number): boolean {
    if (!this.canSendInput()) return false;
    this.flushPendingPointerBeforeEvent(x, y);
    return this.sendPointer({
      type: REMOTE_DESKTOP_DATA_MSG.POINTER,
      ...this.inputBase(),
      kind: REMOTE_DESKTOP_POINTER_KIND.WHEEL,
      deltaX: Math.max(-10_000, Math.min(10_000, deltaX)),
      deltaY: Math.max(-10_000, Math.min(10_000, deltaY)),
      ...(x === undefined ? {} : { x: Math.max(0, Math.min(1, x)) }),
      ...(y === undefined ? {} : { y: Math.max(0, Math.min(1, y)) }),
    });
  }

  key(code: string, key: string, down: boolean, repeat: boolean, modifiers: { control: boolean; alt: boolean; meta?: boolean }): boolean {
    if (!this.canSendInput() || !isRemoteDesktopKeyAllowed(code, modifiers)) return false;
    if (down && !repeat && this.pressedCodes.has(code)) {
      if (!this.sendKeyTransition(code, key, false, false)) return false;
    }
    if (this.liftedModifiers.delete(code)) {
      // Already up on the remote: releasing it is done, pressing it again is
      // an ordinary press.
      if (!down) return true;
    } else if (down && !remoteDesktopModifierKind(code) && !this.restoreLiftedModifiers()) {
      return false;
    }
    const sent = this.sendKeyTransition(code, key, down, repeat);
    if (sent && !down) this.pressedWhileMeta.delete(code);
    return sent;
  }

  /** Record a non-modifier delivered while the browser held Meta. */
  noteMetaChordKey(code: string, key: string, metaHeld: boolean): void {
    if (metaHeld && !remoteDesktopModifierKind(code) && this.pressedCodes.has(code)) {
      this.pressedWhileMeta.set(code, key);
    }
  }

  /**
   * Tap shortcut chords on the remote as self-contained gestures, whatever the
   * operator is physically holding -- used for shortcuts the target spells
   * differently from the controller (see translateRemoteDesktopShortcut), so
   * Command+Left can arrive as a bare Home although Command is still held.
   *
   * Each chord presses its own missing modifiers first, then lifts any held
   * modifier it does not want (in that order, so a held Alt is never released
   * on its own), taps its keys, and releases what it pressed. Lifted modifiers
   * stay up until the next ordinary key needs them.
   */
  tapChords(chords: readonly (readonly RemoteDesktopChordKey[])[]): boolean {
    if (!this.canSendInput()) return false;
    for (const chord of chords) {
      const modifiers = chord.filter((entry) => remoteDesktopModifierKind(entry.code));
      const keys = chord.filter((entry) => !remoteDesktopModifierKind(entry.code));
      const wanted = new Set(modifiers.map((entry) => remoteDesktopModifierKind(entry.code)));
      const pressedHere: RemoteDesktopChordKey[] = [];
      for (const modifier of modifiers) {
        if (this.heldModifierKinds().has(remoteDesktopModifierKind(modifier.code)!)) continue;
        if (!this.sendKeyTransition(modifier.code, modifier.key, true, false)) return this.abandonTap();
        pressedHere.push(modifier);
      }
      if (!this.liftHeldModifiers((kind) => wanted.has(kind))) return this.abandonTap();
      const held = this.heldModifierKinds();
      const flags = { control: held.has('control'), alt: held.has('alt') };
      for (const entry of keys) {
        if (!isRemoteDesktopKeyAllowed(entry.code, flags)
          || !this.sendKeyTransition(entry.code, entry.key, true, false)) return this.abandonTap();
      }
      for (const entry of [...keys].reverse()) {
        if (!this.sendKeyTransition(entry.code, entry.key, false, false)) return this.abandonTap();
      }
      for (const modifier of [...pressedHere].reverse()) {
        if (!this.sendKeyTransition(modifier.code, modifier.key, false, false)) return this.abandonTap();
      }
    }
    return true;
  }

  text(value: string): boolean {
    if (!this.canSendInput()) return false;
    return this.sendTypedText(value);
  }

  /** Paste a clipboard payload remotely with one OS clipboard write + native shortcut. */
  pasteText(value: string): boolean {
    if (!this.canSendInput() || !value) return false;
    if (new TextEncoder().encode(value).byteLength > REMOTE_DESKTOP_LIMITS.PASTE_TEXT_BYTES) {
      const sent = this.sendTypedText(value);
      if (sent) this.publishControlRejection(
        REMOTE_DESKTOP_CONTROL_KIND.PASTE_TEXT,
        REMOTE_DESKTOP_CONTROL_REJECTION.PASTE_TOO_LARGE,
      );
      return sent;
    }
    const chunks = chunkClipboardPasteText(value);
    if (!chunks?.length || this.pendingPaste) return false;
    const id = globalThis.crypto?.randomUUID?.()
      ?? `paste_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
    let finalSequence = -1;
    for (let index = 0; index < chunks.length; index += 1) {
      const base = this.inputBase();
      finalSequence = base.sequence;
      if (!this.sendControl({
        type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
        ...base,
        kind: REMOTE_DESKTOP_CONTROL_KIND.PASTE_TEXT,
        pasteId: id,
        chunkIndex: index,
        chunkCount: chunks.length,
        text: chunks[index],
      })) {
        this.publishControlRejection(
          REMOTE_DESKTOP_CONTROL_KIND.PASTE_TEXT,
          REMOTE_DESKTOP_CONTROL_REJECTION.PASTE_UNAVAILABLE,
        );
        return this.sendTypedText(value);
      }
    }
    const timer = setTimeout(() => {
      const pending = this.pendingPaste;
      if (!pending || pending.id !== id) return;
      this.pendingPaste = null;
      // The native side may have accepted a prefix before the channel died;
      // retrying as typed text is the only bounded fallback available to the
      // viewer and is preferable to silently dropping the user's paste.
      this.sendTypedText(value);
    }, PASTE_TRANSFER_TIMEOUT_MS);
    this.pendingPaste = { id, text: value, finalSequence, timer };
    return true;
  }

  private clearPendingPaste(): void {
    if (this.pendingPaste) clearTimeout(this.pendingPaste.timer);
    this.pendingPaste = null;
  }

  private sendTypedText(value: string): boolean {
    const chunks = chunkRemoteDesktopText(value);
    if (!chunks) return false;
    // A paste shortcut leaves its Control or Command held. Typed underneath
    // it, the text turns into a string of shortcuts on the target (on a Mac,
    // Command+H, Command+W, Command+Q...).
    if (!this.liftHeldModifiers((kind) => kind !== 'control' && kind !== 'meta')) return false;
    for (const text of chunks) {
      if (!this.sendKeyboard({
        type: REMOTE_DESKTOP_DATA_MSG.KEYBOARD,
        ...this.inputBase(),
        kind: REMOTE_DESKTOP_KEYBOARD_KIND.TEXT,
        text,
      })) return false;
    }
    return true;
  }

  releaseAll(): void {
    // A release/epoch transition starts a fresh native input ledger. Any
    // in-flight paste belongs to the old ledger and must not block a new one.
    this.clearPendingPaste();
    this.liftedModifiers.clear();
    this.clearPointerDeliveryState();
    this.lastReliablePointerSyncAt = Number.NEGATIVE_INFINITY;
    if ((this.pressedCodes.size > 0 || this.pressedButtons.size > 0) && this.sessionId) {
      const sent = this.sendControl({
        type: REMOTE_DESKTOP_DATA_MSG.RELEASE_ALL,
        ...this.inputBase(),
      }, false);
      if (!sent) return;
    }
    this.pressedCodes.clear();
    this.pressedWhileMeta.clear();
    this.pressedButtons.clear();
    // Whatever the worker still holds that this viewer no longer tracks (a key it
    // forgot, or one whose release was never sent because nothing was tracked) is
    // let go by this declaration of "nothing is held" -- immediately, not after the
    // settle delay. RELEASE_ALL above only ever fired when something was tracked.
    this.declareHeldInput();
  }

  /** Release captured pointer buttons without disturbing held modifiers. */
  releasePointerButtons(): void {
    for (const button of [...this.pressedButtons]) {
      const sent = this.sendControl({
        type: REMOTE_DESKTOP_DATA_MSG.POINTER,
        ...this.inputBase(),
        kind: REMOTE_DESKTOP_POINTER_KIND.BUTTON_UP,
        button,
      });
      if (!sent) {
        // A selective transition could not be delivered. Fall back to the
        // idempotent worker-side ledger reset rather than leave a button held.
        this.releaseAll();
        return;
      }
      this.pressedButtons.delete(button);
      this.noteHeldInputChanged();
    }
  }

  stop(stopOrigin: RemoteDesktopStopOrigin): void {
    if (this.stopped) return;
    this.releaseAll();
    if (this.requestId && this.sessionId && this.capability) {
      this.signaling.send({
        type: REMOTE_DESKTOP_MSG.STOP,
        requestId: this.requestId,
        sessionId: this.sessionId,
        capability: this.capability,
        stopOrigin,
        ...(this.aggregateBytesReceived > 0
          ? { aggregateBytesReceived: this.aggregateBytesReceived }
          : {}),
      });
    }
    this.teardown(REMOTE_DESKTOP_TERMINAL_REASON.STOPPED_BY_CONTROLLER);
  }

  /**
   * A real Windows logoff destroys the console session that owns DXGI, so the
   * node must move capture to a worker in the next console session. Keep this
   * browser PeerConnection and its last decoded frame, ICE-restart it against
   * the replacement worker, and rebuild only its data channels. The grant,
   * stream element and visible state all survive the handover.
   */
  private async renegotiate(): Promise<void> {
    const authority = this.authorized;
    const peer = this.peer;
    if (!authority || !peer || this.stopped || this.renegotiating) return;
    const signalingEpoch = this.signalingEpoch;
    const renegotiateId = ++this.activeRenegotiateId;
    this.renegotiating = true;
    this.seamlessHandover = true;
    this.negotiationSignalingEpoch = signalingEpoch;
    try {
      this.clearStartTimer();
      this.clearDisconnectTimer();
      this.layoutTransitionSnapshot = null;
      this.clearLayoutTransitionTimer();
      this.releaseAll();
      this.workerInputEnabled = false;
      this.awaitingAnswer = false;
      this.iceRestartInFlight = true;
      this.localIceCandidates = 0;
      this.remoteIceCandidates = 0;
      this.pendingRemoteCandidates.clear();
      this.pendingRemoteCandidateKeys.clear();
      this.retireRemoteIceGeneration();
      if (this.statsTimer) clearInterval(this.statsTimer);
      this.statsTimer = null;
      this.visibilityListenerCleanup?.();
      this.visibilityListenerCleanup = null;
      this.lastStatsPollAt = Number.NEGATIVE_INFINITY;
      this.previousInboundStats = null;
      this.previousJitterBuffer = null;
      this.previousPlaybackStats = null;
      this.latencyBaselineRttMs = null;
      this.mediaBaselineBytesReceived = this.lastMediaBytesReceived ?? 0;
      this.mediaBaselineStreamId = this.lastMediaStreamId;
      this.lastMediaBytesReceived = null;
      this.lastMediaProgressAt = null;
      this.mediaStarted = false;
      this.firstMediaWaitStartedAt = null;
      const supersededChannels = [this.controlChannel, this.keyboardChannel, this.pointerChannel];
      this.controlChannel = null;
      this.keyboardChannel = null;
      this.pointerChannel = null;
      this.channelsReady = false;
      for (const channel of supersededChannels) {
        try { channel?.close(); } catch { /* closed */ }
      }
      this.createDataChannels(peer);
      // Do not publish PREPARING/CONNECTING/RECONNECTING: the existing stream
      // and its last frame remain mounted until the replacement sends frames.
      this.publish({ inputEnabled: false, unlockEnabled: false });
      this.requirePresentedFrameForCurrentTopology();
      const sdp = await this.createAndCommitLocalOffer(peer, { iceRestart: true }, signalingEpoch);
      if (this.stopped || this.peer !== peer || !this.authorityReady()) return;
      if (this.signalingEpoch !== signalingEpoch || this.activeRenegotiateId !== renegotiateId) {
        this.pendingIceRestart = true;
        return;
      }
      if (!sdp) throw new Error('missing_handover_sdp');
      this.awaitingAnswer = true;
      if (!this.signaling.send({
        type: REMOTE_DESKTOP_MSG.OFFER,
        ...this.authorityFields(),
        sdp,
      })) throw new Error('handover_signal_failed');
      this.startTimer = setTimeout(
        () => this.fail(REMOTE_DESKTOP_TERMINAL_REASON.NEGOTIATION_TIMEOUT),
        START_TIMEOUT_MS,
      );
    } catch {
      if (this.signalingEpoch !== signalingEpoch || this.activeRenegotiateId !== renegotiateId) {
        this.pendingIceRestart = true;
        return;
      }
      this.seamlessHandover = false;
      this.iceRestartInFlight = false;
      this.fail(REMOTE_DESKTOP_TERMINAL_REASON.PEER_FAILED);
    } finally {
      if (this.activeRenegotiateId === renegotiateId) {
        this.renegotiating = false;
      }
    }
  }

  private async handleServer(value: unknown): Promise<void> {
    const parsed = validateRemoteDesktopServerMessage(value);
    if (!parsed.ok || this.stopped) return;
    // Consumed by the signaling handshake before START; ignore a duplicate
    // rather than letting a content-free acknowledgement affect a session.
    if (parsed.value.type === REMOTE_DESKTOP_MSG.BOOTSTRAP_REDEEMED) return;
    if (!this.requestId || parsed.value.requestId !== this.requestId) return;
    const message = parsed.value;
    if (message.type === REMOTE_DESKTOP_MSG.AUTHORIZED) {
      if (this.sessionId || !validateRemoteDesktopAuthorized(message).ok) return;
      this.authorized = message;
      this.recordConnectStage('authorizedMs');
      this.publish({ relayBitrateCapBps: message.relayBitrateCapBps });
      await this.preparePeer(message);
      return;
    }
    if (message.type === REMOTE_DESKTOP_MSG.RESUMED) {
      if (!this.matchesAuthority(message) || !this.peer) return;
      this.authorized = { ...message, type: REMOTE_DESKTOP_MSG.AUTHORIZED };
      this.daemonGeneration = message.daemonGeneration;
      this.expiresAt = this.serverDeadlineToLocal(message.expiresAt, message.serverTime);
      this.signalingReconnectAttempts = 0;
      this.signalingReconnectInFlight = false;
      this.signalingDisconnectedAt = null;
      this.clearSignalingReconnectTimer();
      this.clearStartTimer();
      const peerState = this.peer.connectionState;
      const preserveDirectControl = peerState === 'connected'
        && this.channelsReady
        && this.workerInputEnabled
        && message.mode === REMOTE_DESKTOP_ACCESS_MODE.CONTROL
        && message.mode === this.snapshot.mode
        && message.inputEpoch === this.snapshot.inputEpoch;
      if (!preserveDirectControl) {
        this.workerInputEnabled = false;
        this.clearInputAck();
        this.clearPendingPaste();
        this.requirePresentedFrameForCurrentTopology();
      }
      try {
        this.applyPeerIceServers(this.peer, message.iceServers);
      } catch {
        // A connected direct path does not need fresh TURN credentials yet.
        // If recovery needs ICE now, however, continuing with credentials that
        // may have expired during the outage would only manufacture a doomed
        // restart and hide the real failure.
        if (this.pendingIceRestart || peerState === 'disconnected' || peerState === 'failed') {
          this.fail(REMOTE_DESKTOP_TERMINAL_REASON.PEER_FAILED);
          return;
        }
      }
      this.publish({
        state: peerState === 'connected' && this.signalingStableState
          ? this.signalingStableState
          : REMOTE_DESKTOP_STATE.RECONNECTING,
        mode: message.mode,
        inputEpoch: message.inputEpoch,
        inputEnabled: preserveDirectControl ? this.snapshot.inputEnabled : false,
        unlockEnabled: this.computeUnlockEnabled(
          message.mode,
          message.inputEpoch,
          preserveDirectControl ? this.snapshot.inputBlocked : undefined,
        ),
      });
      this.signalingStableState = null;
      if (isOpen(this.controlChannel)) {
        this.sendControl({
          type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
          ...this.inputBase(),
          kind: REMOTE_DESKTOP_CONTROL_KIND.HELLO,
        });
      }
      const peer = this.peer;
      const resumeEpoch = this.signalingEpoch;
      if (this.negotiationSignalingEpoch !== null && this.negotiationSignalingEpoch !== resumeEpoch) {
        // Any negotiation awaiting an ANSWER on the pre-disconnect WebSocket lost
        // its signaling channel (server drops detached ANSWER frames). Reset stale
        // latches and roll back any dangling local offer so restarts converge cleanly.
        this.negotiationSignalingEpoch = null;
        this.activeOfferId += 1;
        this.activeRenegotiateId += 1;
        this.offerInFlight = false;
        this.renegotiating = false;
        this.iceRestartInFlight = false;
        this.awaitingAnswer = false;
        if (peer.signalingState !== 'stable') {
          this.reconcilingSignalingResume = true;
          try {
            await peer.setLocalDescription({ type: 'rollback' });
          } catch {
            // Mock peers or unsupported rollback paths continue best-effort.
          } finally {
            if (this.signalingEpoch === resumeEpoch) {
              this.reconcilingSignalingResume = false;
            }
          }
          if (this.stopped || this.peer !== peer || this.signalingEpoch !== resumeEpoch) return;
        }
      }
      if (this.pendingIceRestart
        || peerState === 'disconnected'
        || peerState === 'failed'
        || peer.connectionState === 'disconnected'
        || peer.connectionState === 'failed') {
        if (this.iceRestartInFlight || this.offerInFlight || this.renegotiating || this.reconcilingSignalingResume) {
          this.pendingIceRestart = true;
        } else {
          this.pendingIceRestart = false;
          await this.restartIce(peer);
        }
      }
      return;
    }
    // Admission errors are request-bound and intentionally have no session or
    // capability yet. Handle them before the authority matcher, which rejects
    // ERROR by design. Otherwise the browser waits for its negotiation timeout
    // and loses the Server's retryable guidance.
    if (message.type === REMOTE_DESKTOP_MSG.ERROR) {
      if (this.pendingModeRequest !== null && message.error === REMOTE_DESKTOP_ERROR.ACCESS_DENIED) {
        this.pendingModeRequest = null;
        this.publish({ modeError: message.error, retryable: message.retryable });
        return;
      }
      if (message.retryable
        && this.signalingDisconnectedAt !== null
        && this.peer?.connectionState === 'connected'
        && (this.deps.now?.() ?? Date.now()) < this.expiresAt) {
        this.clearStartTimer();
        this.signalingReconnectInFlight = false;
        this.signaling.close();
        this.scheduleSignalingReconnect();
        return;
      }
      this.fail(message.error, message.retryable);
      return;
    }
    if (!this.matchesAuthority(message)) return;
    if (message.type === REMOTE_DESKTOP_MSG.ICE_SERVERS_UPDATE) {
      if (this.authorized) {
        this.authorized = {
          ...this.authorized,
          iceServers: message.iceServers,
          ...(message.expiresAt !== undefined ? { expiresAt: message.expiresAt } : {}),
          ...(message.relayBitrateCapBps !== undefined ? { relayBitrateCapBps: message.relayBitrateCapBps } : {}),
        };
      }
      if (message.expiresAt !== undefined) {
        const nextExpiresAt = this.serverDeadlineToLocal(message.expiresAt, message.serverTime);
        if (nextExpiresAt < this.expiresAt) {
          this.expiresAt = nextExpiresAt;
        }
      }
      if (message.relayBitrateCapBps !== undefined) {
        this.publish({ relayBitrateCapBps: message.relayBitrateCapBps });
      }
      const peer = this.peer;
      if (!peer) return;
      const peerState = peer.connectionState;
      try {
        this.applyPeerIceServers(peer, message.iceServers);
      } catch {
        if (message.restartIce || this.pendingIceRestart || peerState === 'disconnected' || peerState === 'failed') {
          this.fail(REMOTE_DESKTOP_TERMINAL_REASON.PEER_FAILED);
          return;
        }
      }
      if (message.restartIce) {
        if (this.isPeerNegotiationBusy(peer)) {
          this.pendingIceRestart = true;
        } else {
          await this.restartIce(peer);
        }
      }
      return;
    }
    if (message.type === REMOTE_DESKTOP_MSG.RENEGOTIATE) {
      await this.renegotiate();
      return;
    }
    if (message.type === REMOTE_DESKTOP_MSG.ANSWER) {
      const peer = this.peer;
      if (!peer
        || !this.awaitingAnswer
        || (this.negotiationSignalingEpoch !== null && this.negotiationSignalingEpoch !== this.signalingEpoch)) {
        return;
      }
      const answerEpoch = this.signalingEpoch;
      await peer.setRemoteDescription({ type: 'answer', sdp: message.sdp });
      if (this.stopped || this.peer !== peer || this.signalingEpoch !== answerEpoch) return;
      this.awaitingAnswer = false;
      this.negotiationSignalingEpoch = null;
      this.recordConnectStage('answerMs', true);
      try {
        await this.pendingRemoteCandidates.flush(async (candidate) => {
          const key = this.remoteCandidateKey(candidate);
          this.pendingRemoteCandidateKeys.delete(key);
          await this.applyRemoteIceCandidate(peer, candidate, key);
        });
      } catch {
        // applyRemoteIceCandidate has already classified the failure. This
        // catch only protects the event callback from an unexpected exception.
      }
      if (this.stopped || this.peer !== peer || this.signalingEpoch !== answerEpoch) return;
      // An ICE restart or RENEGOTIATE on an already-connected peer stays
      // `connected` throughout, so no `connectionstatechange('connected')` edge
      // fires after ANSWER. Clear startTimer and idempotently resume stats.
      if (peer.connectionState === 'connected') {
        this.clearStartTimer();
        this.finishConnectedPeer(peer);
      }
      if (this.pendingIceRestart
        && !this.reconcilingSignalingResume
        && !this.offerInFlight
        && !this.renegotiating
        && !this.awaitingAnswer
        && peer.signalingState === 'stable') {
        this.pendingIceRestart = false;
        this.iceRestartInFlight = false;
        await this.restartIce(peer);
      }
      return;
    }
    if (message.type === REMOTE_DESKTOP_MSG.ICE) {
      this.remoteIceCandidates++;
      if (this.remoteIceCandidates > REMOTE_DESKTOP_LIMITS.MAX_ICE_CANDIDATES) {
        this.fail(REMOTE_DESKTOP_TERMINAL_REASON.PROTOCOL_ERROR);
        return;
      }
      const candidate = { candidate: message.candidate, sdpMid: message.mid };
      if (!this.peer?.remoteDescription || this.awaitingAnswer) {
        const key = this.remoteCandidateKey(candidate);
        if (!this.appliedRemoteCandidateKeys.has(key)
          && !this.retiredRemoteCandidateKeys.has(key)
          && !this.pendingRemoteCandidateKeys.has(key)) {
          this.pendingRemoteCandidates.push(candidate);
          this.pendingRemoteCandidateKeys.add(key);
        }
      } else {
        const peer = this.peer;
        await this.applyRemoteIceCandidate(peer, candidate, this.remoteCandidateKey(candidate));
      }
      return;
    }
    if (message.type === REMOTE_DESKTOP_MSG.MODE_STATE) {
      if (message.inputEpoch < this.snapshot.inputEpoch) return;
      if (message.inputEpoch !== this.snapshot.inputEpoch
        || message.mode !== this.snapshot.mode) {
        this.workerInputEnabled = false;
        this.clearInputAck();
        this.clearPendingPaste();
      }
      this.publish({
        mode: message.mode,
        inputEpoch: message.inputEpoch,
        inputEnabled: false,
        unlockEnabled: this.computeUnlockEnabled(message.mode, message.inputEpoch),
        modeError: undefined,
      });
      this.pendingModeRequest = null;
      if (message.mode === REMOTE_DESKTOP_ACCESS_MODE.VIEW) this.releaseAll();
      return;
    }
    if (message.type === REMOTE_DESKTOP_MSG.STATUS) {
      if (message.inputEpoch !== this.snapshot.inputEpoch || message.mode !== this.snapshot.mode) return;
      const statusMatchesConsumedTopology = message.selectedDisplayId !== undefined
        && message.layoutRevision !== undefined
        && message.selectedDisplayId === this.snapshot.selectedDisplayId
        && message.layoutRevision === this.snapshot.layoutRevision
        && this.snapshot.displays.some((display) => (
          display.id === message.selectedDisplayId && display.available
        ));
      if (
        this.layoutTransitionSnapshot
        && (message.state === REMOTE_DESKTOP_STATE.DIRECT || message.state === REMOTE_DESKTOP_STATE.RELAYED)
        && message.inputEnabled
        && statusMatchesConsumedTopology
      ) {
        this.restoreLayoutTransition();
      }
      const statusMatchesPresentedFrame = statusMatchesConsumedTopology
        && this.presentedLayoutRevision === message.layoutRevision
        && this.presentedDisplayId === message.selectedDisplayId;
      this.workerInputEnabled = message.inputEnabled && statusMatchesPresentedFrame;
      if (message.inputEnabled && !statusMatchesPresentedFrame) this.releaseAll();
      const previousRoute = this.snapshot.route;
      this.publish({
        state: message.state,
        route: message.route,
        inputEnabled: this.channelsReady
          && this.workerInputEnabled
          && message.mode === REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
        unlockEnabled: this.computeUnlockEnabled(
          message.mode,
          message.inputEpoch,
          message.inputBlocked,
        ),
        atomicButtonClick: message.atomicButtonClick === true,
        qualityPreferenceSupported: message.qualityPreference === true,
        qualityUltraSupported: message.qualityUltra === true,
        qualityFpsUncappedSupported: message.qualityFpsUncapped === true,
        viewerCount: message.viewerCount,
        controllerCount: message.controllerCount,
        signInScreen: message.signInScreen === true,
        unlockAvailable: message.unlockAvailable === true,
        inputBlocked: message.inputBlocked,
        ...(isKvmTargetOs(message.kvmTargetOs) ? { kvmTargetOs: message.kvmTargetOs } : {}),
      });
      if (previousRoute !== message.route) {
        this.resetLatencyGuard();
        this.previousInboundStats = null;
        this.previousJitterBuffer = null;
        this.previousPlaybackStats = null;
      }
      this.flushQualityPreference();
      this.flushClipboardSync();
      this.flushAudioEnabled();
      if (message.inputBlocked === REMOTE_DESKTOP_INPUT_BLOCKED.AWAITING_FRAME
        && !this.pendingPresentedFrame) {
        // The node is waiting for a frame of the current layout and this client
        // has nothing queued to acknowledge with — a topology whose frame was
        // already consumed, or one that arrived without a usable selection.
        // Re-arm from what it knows, or input stays off for the whole session.
        this.requirePresentedFrameForCurrentTopology();
      }
      if (message.state === REMOTE_DESKTOP_STATE.DIRECT || message.state === REMOTE_DESKTOP_STATE.RELAYED) {
        this.clearStartTimer();
      }
      return;
    }
    if (message.type === REMOTE_DESKTOP_MSG.TERMINAL) {
      this.teardown(message.reason);
      return;
    }
  }

  /**
   * The Server's absolute deadline on this browser's clock. A browser clock
   * minutes off otherwise ends the session early or keeps input enabled past
   * the grant. Without a Server time (older Server) it is used as sent.
   */
  private serverDeadlineToLocal(serverDeadline: number, serverTime: number | undefined): number {
    const offset = oneWayServerOffsetMs(serverTime, this.deps.now?.() ?? Date.now());
    return serverDeadline - offset;
  }

  private async preparePeer(authority: Extract<RemoteDesktopServerMessage, { type: typeof REMOTE_DESKTOP_MSG.AUTHORIZED }>): Promise<void> {
    this.streamGeneration += 1;
    this.lastPresentedFrame = null;
    this.lastMediaStreamId = null;
    this.mediaBaselineBytesReceived = 0;
    this.mediaBaselineStreamId = null;
    this.layoutTransitionSnapshot = null;
    this.clearLayoutTransitionTimer();
    this.sessionId = authority.sessionId;
    this.capability = authority.capability;
    this.daemonGeneration = authority.daemonGeneration;
    this.expiresAt = this.serverDeadlineToLocal(authority.expiresAt, authority.serverTime);
    this.audioTrackCleanup?.();
    this.audioTrackCleanup = null;
    this.publish({
      state: REMOTE_DESKTOP_STATE.PREPARING,
      streamGeneration: this.streamGeneration,
      mode: authority.mode,
      inputEpoch: authority.inputEpoch,
      inputEnabled: false,
      unlockEnabled: false,
      audioStream: null,
      connectTimings: { ...this.connectTimings },
    });
    const basePeerConfig: RTCConfiguration = {
      iceServers: toWebRtcIceServers(authority.iceServers),
      bundlePolicy: 'max-bundle',
    };
    const createPeer = this.deps.createPeer ?? ((configuration) => new RTCPeerConnection(configuration));
    const preferredPeerConfig: RTCConfiguration = {
      ...basePeerConfig,
      iceCandidatePoolSize: DEFAULT_ICE_CANDIDATE_POOL_SIZE,
    };
    let peer: RTCPeerConnection;
    try {
      this.peerBaseConfig = preferredPeerConfig;
      peer = createPeer(preferredPeerConfig);
    } catch {
      this.peerBaseConfig = basePeerConfig;
      peer = createPeer(basePeerConfig);
    }
    this.peer = peer;
    const transceiver = peer.addTransceiver('video', { direction: 'recvonly' });
    const capabilities = getCachedRtpReceiverCapabilities('video');
    this.decodeMonitor = new DecodeTimeMonitor();
    if (capabilities) {
      applyH264ReceiveCodecPreference(transceiver, capabilities.codecs, {
        dropVp8Vp9: shouldPreferH264(this.decodeFallbackStore(), this.deps.now?.() ?? Date.now()),
      });
    }
    // Minimize jitter buffer delay on both W3C standard (Chrome 123+, Safari 18.4+,
    // Firefox, iOS WKWebView) and legacy Chromium hint so interactive control stays low-latency.
    applyLowLatencyReceiverHints(transceiver.receiver, 'video');
    const audioTransceiver = peer.addTransceiver('audio', { direction: 'recvonly' });
    const audioCapabilities = getCachedRtpReceiverCapabilities('audio');
    if (audioCapabilities) {
      applyOpusStereoReceiveCodecPreference(audioTransceiver, audioCapabilities.codecs);
    }
    applyLowLatencyReceiverHints(audioTransceiver.receiver, 'audio');
    this.createDataChannels(peer);
    peer.addEventListener('track', (event) => {
      const track = event.track;
      applyLowLatencyReceiverHints(event.receiver, track.kind === 'audio' ? 'audio' : 'video');
      if (track.kind === 'audio') {
        this.audioTrackCleanup?.();
        const audioStream = createSingleTrackMediaStream(track, event.streams[0]);
        const onAudioEnded = () => {
          if (this.stopped || this.peer !== peer) return;
          if (this.snapshot.audioStream === audioStream) {
            this.publish({ audioStream: null });
          }
        };
        track.addEventListener('ended', onAudioEnded);
        this.audioTrackCleanup = () => {
          track.removeEventListener('ended', onAudioEnded);
        };
        this.publish({ audioStream });
        return;
      }
      this.diagnosticTrackCleanup?.();
      const recordTrackState = (
        type: typeof REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.TRACK
          | typeof REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.TRACK_MUTE
          | typeof REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.TRACK_UNMUTE
          | typeof REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.TRACK_ENDED,
      ) => {
        if (this.stopped || this.peer !== peer) return;
        this.recordBrowserDiagnostic({
          type,
          trackMuted: track.muted,
          trackReadyState: track.readyState,
        });
      };
      const onMute = () => recordTrackState(REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.TRACK_MUTE);
      const onUnmute = () => recordTrackState(REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.TRACK_UNMUTE);
      const onEnded = () => recordTrackState(REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.TRACK_ENDED);
      track.addEventListener('mute', onMute);
      track.addEventListener('unmute', onUnmute);
      track.addEventListener('ended', onEnded);
      this.diagnosticTrackCleanup = () => {
        track.removeEventListener('mute', onMute);
        track.removeEventListener('unmute', onUnmute);
        track.removeEventListener('ended', onEnded);
      };
      recordTrackState(REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.TRACK);
      const stream = createSingleTrackMediaStream(track, event.streams[0]);
      this.publish({ stream });
    });
    peer.addEventListener('icecandidate', (event) => {
      // Gathering ends with a candidate carrying an EMPTY candidate line, and
      // then with a null one. Firefox emits both (measured on Firefox 156);
      // Chromium emits only the null one. The empty marker names no address
      // and nothing can be done with it, so it is not sent.
      if (!event.candidate?.candidate || !this.authorityReady()) return;
      this.localIceCandidates++;
      if (this.localIceCandidates > REMOTE_DESKTOP_LIMITS.MAX_ICE_CANDIDATES) {
        this.fail(REMOTE_DESKTOP_TERMINAL_REASON.PROTOCOL_ERROR);
        return;
      }
      this.signaling.send({
        type: REMOTE_DESKTOP_MSG.ICE,
        ...this.authorityFields(),
        candidate: event.candidate.candidate,
        mid: event.candidate.sdpMid ?? '0',
      });
    });
    peer.addEventListener('connectionstatechange', () => {
      if (this.peer !== peer) return;
      if (peer.connectionState === 'connected') {
        this.recordConnectStage('iceConnectedMs', true);
      }
      this.recordBrowserDiagnostic({
        type: REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.PEER_CONNECTION_STATE,
        connectionState: peer.connectionState,
        iceConnectionState: peer.iceConnectionState,
        signalingState: peer.signalingState,
      });
      if (peer.connectionState === 'failed' || peer.connectionState === 'closed') {
        if (peer.connectionState === 'failed') void this.restartIce(peer);
        else this.fail(REMOTE_DESKTOP_TERMINAL_REASON.PEER_FAILED);
      } else if (peer.connectionState === 'disconnected') {
        this.clearDisconnectTimer();
        this.disconnectTimer = setTimeout(() => {
          this.disconnectTimer = null;
          void this.restartIce(peer);
        }, 1_500);
      } else if (peer.connectionState === 'connecting') {
        this.clearDisconnectTimer();
        if (!this.seamlessHandover) {
          this.publish({ state: REMOTE_DESKTOP_STATE.CONNECTING });
        }
      } else if (peer.connectionState === 'connected') {
        this.finishConnectedPeer(peer);
        if (this.pendingIceRestart && !this.isPeerNegotiationBusy(peer)) {
          this.pendingIceRestart = false;
          void this.restartIce(peer);
        }
      }
    });
    peer.addEventListener('iceconnectionstatechange', () => {
      if (this.stopped || this.peer !== peer) return;
      if (peer.iceConnectionState === 'connected' || peer.iceConnectionState === 'completed') {
        this.recordConnectStage('iceConnectedMs', true);
      }
      this.recordBrowserDiagnostic({
        type: REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.PEER_ICE_STATE,
        connectionState: peer.connectionState,
        iceConnectionState: peer.iceConnectionState,
        signalingState: peer.signalingState,
      });
    });
    peer.addEventListener('signalingstatechange', () => {
      if (this.stopped || this.peer !== peer) return;
      this.recordBrowserDiagnostic({
        type: REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.PEER_SIGNALING_STATE,
        connectionState: peer.connectionState,
        iceConnectionState: peer.iceConnectionState,
        signalingState: peer.signalingState,
      });
    });
    const signalingEpoch = this.signalingEpoch;
    const offerId = ++this.activeOfferId;
    this.negotiationSignalingEpoch = signalingEpoch;
    this.offerInFlight = true;
    try {
      const sdp = await this.createAndCommitLocalOffer(peer, undefined, signalingEpoch);
      if (this.stopped || this.peer !== peer) return;
      if (this.signalingEpoch !== signalingEpoch || this.activeOfferId !== offerId) {
        this.pendingIceRestart = true;
        return;
      }
      if (!sdp || !this.authorityReady()) {
        this.fail(REMOTE_DESKTOP_ERROR.INTERNAL_ERROR);
        return;
      }
      this.recordConnectStage('offerCreatedMs');
      this.publish({ state: REMOTE_DESKTOP_STATE.CONNECTING, connectTimings: { ...this.connectTimings } });
      this.awaitingAnswer = true;
      this.signaling.send({
        type: REMOTE_DESKTOP_MSG.OFFER,
        ...this.authorityFields(),
        sdp,
      });
    } finally {
      if (this.activeOfferId === offerId) {
        this.offerInFlight = false;
      }
    }
  }

  private createDataChannels(peer: RTCPeerConnection): void {
    const control = peer.createDataChannel(REMOTE_DESKTOP_CHANNEL.CONTROL, { ordered: true });
    const keyboard = peer.createDataChannel(REMOTE_DESKTOP_CHANNEL.KEYBOARD, { ordered: true });
    const pointer = peer.createDataChannel(REMOTE_DESKTOP_CHANNEL.POINTER, { ordered: false, maxRetransmits: 0 });
    this.controlChannel = control;
    this.keyboardChannel = keyboard;
    this.pointerChannel = pointer;
    control.addEventListener('message', (event) => {
      if (this.stopped || this.controlChannel !== control) return;
      this.handleData(event.data);
    });
    // Send HELLO before updateChannelReadiness flushes quality/clipboard/audio preferences.
    control.addEventListener('open', () => {
      if (this.stopped || this.controlChannel !== control) return;
      this.sendControl({
        type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
        ...this.inputBase(),
        kind: REMOTE_DESKTOP_CONTROL_KIND.HELLO,
      });
    });
    for (const channel of [control, keyboard, pointer]) {
      channel.binaryType = 'arraybuffer';
      channel.bufferedAmountLowThreshold = DATA_BUFFER_LOW_WATER_BYTES;
      channel.addEventListener('open', () => {
        if (this.stopped || this.peer !== peer || ![
          this.controlChannel, this.keyboardChannel, this.pointerChannel,
        ].includes(channel)) return;
        this.updateChannelReadiness();
      });
      channel.addEventListener('close', () => {
        // The old SCTP association closes its channels during an in-place ICE
        // handover. Only a channel that is still current may fail the session.
        if (this.peer !== peer || ![
          this.controlChannel, this.keyboardChannel, this.pointerChannel,
        ].includes(channel)) return;
        this.releaseAll();
        this.updateChannelReadiness();
        if (!this.stopped && this.peer === peer) {
          // Closed RTCDataChannels cannot reopen, and native workers reject
          // duplicate channel labels on an existing PeerSession. Fail with
          // PEER_FAILED so RemoteDesktopConnectionManager replaces the peer cleanly.
          this.fail(REMOTE_DESKTOP_TERMINAL_REASON.PEER_FAILED);
        }
      });
    }
    const onBackpressureDrained = (channel: RTCDataChannel) => {
      if (this.stopped) return;
      if (channel !== this.pointerChannel && channel !== this.controlChannel) return;
      if (!this.pointerBackpressureWaiting || !this.pendingPointerMove || !this.canSendInput()) return;
      this.nextPointerRetryAt = Number.NEGATIVE_INFINITY;
      const delivered = this.flushPointerMove();
      if (delivered && this.pointerFrame === null && !this.stopped) {
        this.schedulePointerFrame();
      }
    };
    pointer.addEventListener('bufferedamountlow', () => onBackpressureDrained(pointer));
    control.addEventListener('bufferedamountlow', () => onBackpressureDrained(control));
  }

  private publishControlRejection(
    kind: RemoteDesktopControlKind,
    reason: RemoteDesktopControlRejection,
    displayId?: string,
  ): void {
    this.controlRejectionId += 1;
    this.publish({
      controlRejection: {
        id: this.controlRejectionId,
        kind,
        reason,
        ...(displayId === undefined ? {} : { displayId }),
      },
    });
  }

  private handleData(raw: unknown): void {
    const text = decodeDataChannelPayload(raw);
    if (!text) return;
    let value: unknown;
    try { value = JSON.parse(text); } catch { return; }
    const parsed = validateRemoteDesktopDataMessage(value);
    if (!parsed.ok || parsed.value.sessionId !== this.sessionId) return;
    if (parsed.value.type === REMOTE_DESKTOP_DATA_MSG.DISPLAY_TOPOLOGY) {
      const topology = parsed.value;
      if (topology.layoutRevision < this.snapshot.layoutRevision) return;
      const previousSelected = this.snapshot.displays.find((display) => (
        display.id === this.snapshot.selectedDisplayId && display.available
      ));
      const selected = topology.displays.find((display) => (
        display.id === topology.selectedDisplayId && display.available
      ));
      const sameRevisionAndDisplay = topology.layoutRevision === this.snapshot.layoutRevision
        && topology.selectedDisplayId === this.snapshot.selectedDisplayId
        && Boolean(
          previousSelected
          && selected
          && previousSelected.width === selected.width
          && previousSelected.height === selected.height,
        );
      if (
        sameRevisionAndDisplay
        && this.presentedLayoutRevision === topology.layoutRevision
        && this.presentedDisplayId === topology.selectedDisplayId
      ) {
        this.layoutTransitionSnapshot = null;
        this.clearLayoutTransitionTimer();
        this.recordConnectStage('topologyMs');
        this.publish({
          displays: topology.displays,
          selectedDisplayId: topology.selectedDisplayId,
          layoutRevision: topology.layoutRevision,
          connectTimings: { ...this.connectTimings },
        });
        this.flushAudioEnabled();
        return;
      }
      const isInitialOrSameRevision = this.snapshot.layoutRevision === 0
        || topology.layoutRevision === this.snapshot.layoutRevision;
      if (!isInitialOrSameRevision) {
        this.lastPresentedFrame = null;
      }
      if (topology.layoutRevision !== this.snapshot.layoutRevision) this.releaseAll();
      this.layoutTransitionSnapshot = null;
      this.clearLayoutTransitionTimer();
      this.workerInputEnabled = false;
      this.presentedLayoutRevision = 0;
      this.presentedDisplayId = null;
      this.pendingPresentedFrame = selected ? {
        layoutRevision: topology.layoutRevision,
        displayId: selected.id,
        displayWidth: selected.width,
        displayHeight: selected.height,
      } : null;
      this.recordConnectStage('topologyMs');
      this.publish({
        displays: topology.displays,
        selectedDisplayId: topology.selectedDisplayId,
        layoutRevision: topology.layoutRevision,
        inputEnabled: false,
        connectTimings: { ...this.connectTimings },
      });
      this.tryAcknowledgeCachedFrame(isInitialOrSameRevision);
      this.flushAudioEnabled();
    } else if (parsed.value.type === REMOTE_DESKTOP_DATA_MSG.QUALITY) {
      const { type: _type, protocolVersion: _protocol, sessionId: _session, sequence: _sequence, ...quality } = parsed.value;
      this.publish({ quality });
    } else if (parsed.value.type === REMOTE_DESKTOP_DATA_MSG.ENCODER) {
      const { type: _type, protocolVersion: _protocol, sessionId: _session, sequence: _sequence, ...encoder } = parsed.value;
      this.publish({ encoder });
    } else if (parsed.value.type === REMOTE_DESKTOP_DATA_MSG.CLIPBOARD) {
      const pending = this.pendingClipboardRequests.get(parsed.value.requestId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingClipboardRequests.delete(parsed.value.requestId);
      pending.resolve(parsed.value.available ? parsed.value.text ?? null : null);
    } else if (parsed.value.type === REMOTE_DESKTOP_DATA_MSG.CLIPBOARD_UPDATE) {
      if (!this.snapshot.inputEnabled
        || this.snapshot.mode !== REMOTE_DESKTOP_ACCESS_MODE.CONTROL
        || this.snapshot.inputEpoch <= 0
        || parsed.value.inputEpoch !== this.snapshot.inputEpoch) {
        return;
      }
      this.clipboardUpdateId += 1;
      this.publish({
        remoteClipboardUpdate: {
          id: this.clipboardUpdateId,
          text: parsed.value.text,
          inputEpoch: parsed.value.inputEpoch,
        },
      });
    } else if (parsed.value.type === REMOTE_DESKTOP_DATA_MSG.CONTROL_REJECTED) {
      if (parsed.value.kind === REMOTE_DESKTOP_CONTROL_KIND.PASTE_TEXT
        && parsed.value.reason === REMOTE_DESKTOP_CONTROL_REJECTION.PASTE_UNAVAILABLE
        && this.pendingPaste) {
        const pending = this.pendingPaste;
        this.clearPendingPaste();
        this.sendTypedText(pending.text);
      }
      if (parsed.value.kind === REMOTE_DESKTOP_CONTROL_KIND.SET_QUALITY_PREFERENCE
        && parsed.value.reason === REMOTE_DESKTOP_CONTROL_REJECTION.QUALITY_UNAVAILABLE) {
        // Older/current workers do not echo a request id. The last sent key is
        // therefore the only safe correlation available to this wire version;
        // remember it so repeated STATUS frames cannot replay the refusal.
        const effective = this.effectiveQualityPreference();
        const key = effective ? JSON.stringify(this.wireQualityPreference(effective)) : null;
        if (key !== null) {
          if (key === this.rejectedQualityPreferenceKey) return;
          this.rejectedQualityPreferenceKey = key;
          this.sentQualityPreferenceKey = key;
        }
      }
      if (parsed.value.kind === REMOTE_DESKTOP_CONTROL_KIND.SELECT_DISPLAY
        || parsed.value.kind === REMOTE_DESKTOP_CONTROL_KIND.SET_DISPLAY_MODE
        || parsed.value.kind === REMOTE_DESKTOP_CONTROL_KIND.SET_DISPLAY_SCALE) {
        this.restoreLayoutTransition();
      }
      this.publishControlRejection(
        parsed.value.kind,
        parsed.value.reason,
        parsed.value.displayId,
      );
    } else if (parsed.value.type === REMOTE_DESKTOP_DATA_MSG.CONTROL
      && parsed.value.kind === REMOTE_DESKTOP_CONTROL_KIND.INPUT_ACK
      && parsed.value.layoutRevision === this.snapshot.layoutRevision
      && parsed.value.inputEpoch === this.snapshot.inputEpoch
      && parsed.value.acknowledgedSequence !== undefined) {
      const acknowledged = parsed.value.acknowledgedSequence;
      // Correlate paste completion before the generic monotonic input-ack
      // projection. A keyboard/pointer ACK may advance that projection past
      // this sequence, but it cannot acknowledge the paste itself; conversely
      // a delayed exact paste ACK must still retire the pending transfer.
      if (acknowledged < this.sequence
        && this.pendingPaste && acknowledged === this.pendingPaste.finalSequence) {
        this.clearPendingPaste();
      }
      if (acknowledged < this.sequence
        && acknowledged > (this.snapshot.lastAcknowledgedInputSequence ?? -1)) {
        this.publish({ lastAcknowledgedInputSequence: acknowledged });
      }
      if (acknowledged < this.sequence
        && this.pendingInputAckSequence !== null
        && acknowledged >= this.pendingInputAckSequence) {
        this.pendingInputAckSequence = null;
        if (this.inputAckTimer) clearTimeout(this.inputAckTimer);
        this.inputAckTimer = null;
      }
    }
  }

  private flushPointerMove(): boolean {
    const move = this.pendingPointerMove;
    this.pendingPointerMove = null;
    this.clearPointerFallbackTimer();
    if (!move) return false;
    if (!this.canSendInput()) {
      this.pointerMoveGateRejected += 1;
      return false;
    }
    const now = this.deps.now?.() ?? Date.now();
    const recordFailure = () => {
      this.pendingPointerMove = move;
      this.pointerBackpressureWaiting = true;
      const reliableEligibleAt = Number.isFinite(this.lastReliablePointerSyncAt)
        ? this.lastReliablePointerSyncAt + POINTER_RELIABLE_SYNC_INTERVAL_MS
        : now;
      if (now < reliableEligibleAt) {
        // Target the remainder of the active 40ms reliable-mirror window first.
        this.nextPointerRetryAt = reliableEligibleAt;
      } else {
        const backoff = this.pointerRetryBackoffMs;
        this.nextPointerRetryAt = now + backoff;
        this.pointerRetryBackoffMs = Math.min(POINTER_RETRY_MAX_BACKOFF_MS, backoff * 2);
      }
      this.schedulePointerFallback(now);
    };
    const resetBackpressureState = () => {
      this.pointerBackpressureWaiting = false;
      this.nextPointerRetryAt = Number.NEGATIVE_INFINITY;
      this.pointerRetryBackoffMs = POINTER_RELIABLE_SYNC_INTERVAL_MS;
      this.lastPointerFlushAt = now;
    };
    let mirroredThisFlush = false;
    if (now - this.lastReliablePointerSyncAt >= POINTER_RELIABLE_SYNC_INTERVAL_MS
      && this.sendReliablePointerSync({
        type: REMOTE_DESKTOP_DATA_MSG.POINTER,
        ...this.inputBase(),
        kind: REMOTE_DESKTOP_POINTER_KIND.MOVE,
        ...move,
      })) {
      // The low-latency pointer channel intentionally drops stale packets.
      // Periodically mirror the newest absolute position on the reliable
      // control channel so the remote cursor always converges to the local
      // cursor even when the final unreliable datagram is lost.
      this.lastReliablePointerSyncAt = now;
      this.pointerMovesMirrored += 1;
      mirroredThisFlush = true;
    }
    if (!isOpen(this.pointerChannel)) {
      this.pointerMoveChannelUnavailable += 1;
      if (!mirroredThisFlush) recordFailure();
      else resetBackpressureState();
      return mirroredThisFlush;
    }
    if (this.pointerChannel.bufferedAmount > DATA_BUFFER_HIGH_WATER_BYTES) {
      // Retain undelivered coordinates when the reliable channel could not
      // mirror them yet, so bufferedamountlow or bounded backoff delivers them.
      this.pointerMoveBackpressureDrops += 1;
      if (!mirroredThisFlush) recordFailure();
      else resetBackpressureState();
      return mirroredThisFlush;
    }
    if (this.sendPointer({
      type: REMOTE_DESKTOP_DATA_MSG.POINTER,
      ...this.inputBase(),
      kind: REMOTE_DESKTOP_POINTER_KIND.MOVE,
      ...move,
    })) {
      this.pointerMovesSent += 1;
      resetBackpressureState();
      return true;
    }
    this.pointerMoveSendFailures += 1;
    if (!mirroredThisFlush) recordFailure();
    else resetBackpressureState();
    return mirroredThisFlush;
  }

  private startStats(peer: RTCPeerConnection): void {
    if (this.statsTimer || typeof peer.getStats !== 'function') return;
    this.lastStatsPollAt = Number.NEGATIVE_INFINITY;
    const readVisible = () => this.deps.isDocumentVisible?.()
      ?? (typeof document === 'undefined' || document.visibilityState === 'visible');
    this.lastStatsPollVisible = readVisible();
    const tick = () => {
      const visible = readVisible();
      const now = this.deps.now?.() ?? Date.now();
      const visibilityChanged = visible !== this.lastStatsPollVisible;
      if (!visible && !visibilityChanged && now - this.lastStatsPollAt < HIDDEN_STATS_POLL_INTERVAL_MS) {
        return;
      }
      this.lastStatsPollVisible = visible;
      this.lastStatsPollAt = now;
      void this.collectStats(peer);
    };
    tick();
    this.statsTimer = setInterval(tick, 1_000);
    if (!this.visibilityListenerCleanup && typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      const onVisibilityChange = () => {
        if (this.stopped || this.peer !== peer) return;
        if (readVisible()) {
          this.lastStatsPollVisible = true;
          this.lastStatsPollAt = this.deps.now?.() ?? Date.now();
          void this.collectStats(peer);
        }
      };
      document.addEventListener('visibilitychange', onVisibilityChange);
      this.visibilityListenerCleanup = () => {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      };
    }
  }

  private updateChannelReadiness(): void {
    this.channelsReady = isOpen(this.controlChannel)
      && isOpen(this.keyboardChannel)
      && isOpen(this.pointerChannel);
    if (!this.channelsReady) this.clearPendingPaste();
    // A reopened channel is a new worker session: it has no preference yet.
    if (!isOpen(this.controlChannel)) {
      this.sentQualityPreferenceKey = null;
      this.rejectedQualityPreferenceKey = null;
      this.sentClipboardSyncKey = null;
      this.sentClipboardChannel = null;
      this.sentAudioEnabledKey = null;
      this.sentAudioChannel = null;
    } else {
      this.flushQualityPreference();
      this.flushClipboardSync();
      this.flushAudioEnabled();
    }
    if (this.channelsReady && !this.dataKeepaliveTimer) {
      this.dataKeepaliveTimer = setInterval(() => {
        if (!this.channelsReady || this.stopped) return;
        this.sendControl({
          type: REMOTE_DESKTOP_DATA_MSG.CONTROL,
          ...this.inputBase(),
          kind: REMOTE_DESKTOP_CONTROL_KIND.KEEPALIVE,
        });
      }, REMOTE_DESKTOP_LIMITS.DATA_KEEPALIVE_INTERVAL_MS);
    } else if (!this.channelsReady && this.dataKeepaliveTimer) {
      clearInterval(this.dataKeepaliveTimer);
      this.dataKeepaliveTimer = null;
    }
    this.publish({
      inputEnabled: this.channelsReady
        && this.workerInputEnabled
        && this.presentedLayoutRevision === this.snapshot.layoutRevision
        && this.presentedDisplayId === this.snapshot.selectedDisplayId
        && this.snapshot.mode === REMOTE_DESKTOP_ACCESS_MODE.CONTROL
        && this.snapshot.inputEpoch > 0,
      unlockEnabled: this.computeUnlockEnabled(
        this.snapshot.mode,
        this.snapshot.inputEpoch,
        this.channelsReady && this.snapshot.inputBlocked === REMOTE_DESKTOP_INPUT_BLOCKED.CHANNELS
          ? undefined
          : this.snapshot.inputBlocked,
      ),
    });
    this.tryAcknowledgeCachedFrame(this.presentedLayoutRevision === 0);
  }

  private async collectStats(peer: RTCPeerConnection): Promise<void> {
    if (this.statsInFlight || this.stopped || this.peer !== peer) return;
    this.statsInFlight = true;
    try {
      const report = await peer.getStats();
      if (this.stopped || this.peer !== peer) return;
      const entries: Array<Record<string, unknown>> = [];
      let rttMs: number | undefined;
      report.forEach((entry) => {
        const value = entry as unknown as Record<string, unknown>;
        entries.push(value);
        if (value.type === 'candidate-pair' && value.state === 'succeeded'
          && value.nominated === true && typeof value.currentRoundTripTime === 'number'
          && Number.isFinite(value.currentRoundTripTime)) {
          rttMs = Math.max(0, Math.min(3_600_000, value.currentRoundTripTime * 1_000));
        }
      });
      if (this.trafficPeer !== peer) {
        this.trafficPeer = peer;
        this.trafficCounter.nextPeer();
      }
      let measuredTraffic = false;
      for (const entry of entries) {
        if (entry.type !== 'transport' || typeof entry.id !== 'string'
          || !isTrafficCounter(entry.bytesSent) || !isTrafficCounter(entry.bytesReceived)) continue;
        this.trafficCounter.observe(entry.id, { bytesSent: entry.bytesSent, bytesReceived: entry.bytesReceived }, typeof entry.timestamp === 'number' ? entry.timestamp : undefined);
        measuredTraffic = true;
      }
      const traffic = measuredTraffic ? { traffic: { ...this.trafficCounter.total } } : {};
      const inbound = entries.find((value) => value.type === 'inbound-rtp'
        && (value.kind === 'video' || value.mediaType === 'video'));
      if (inbound) this.observeDecodeTime(entries, inbound);
      if (inbound) {
        const diagnosticNumber = (name: string, multiplier = 1): number | undefined => {
          const value = inbound[name];
          return typeof value === 'number' && Number.isFinite(value)
            ? Math.max(0, Math.round(value * multiplier))
            : undefined;
        };
        this.recordBrowserDiagnostic({
          type: REMOTE_DESKTOP_BROWSER_DIAGNOSTIC_EVENT.INBOUND_STATS,
          connectionState: peer.connectionState,
          iceConnectionState: peer.iceConnectionState,
          signalingState: peer.signalingState,
          bytesReceived: diagnosticNumber('bytesReceived'),
          packetsReceived: diagnosticNumber('packetsReceived'),
          framesReceived: diagnosticNumber('framesReceived'),
          framesDecoded: diagnosticNumber('framesDecoded'),
          keyFramesDecoded: diagnosticNumber('keyFramesDecoded'),
          framesDropped: diagnosticNumber('framesDropped'),
          freezeCount: diagnosticNumber('freezeCount'),
          totalFreezesDurationMs: diagnosticNumber('totalFreezesDuration', 1_000),
          jitterBufferDelayMs: diagnosticNumber('jitterBufferDelay', 1_000),
          jitterBufferEmittedCount: diagnosticNumber('jitterBufferEmittedCount'),
          documentVisible: this.deps.isDocumentVisible?.()
            ?? (typeof document === 'undefined' || document.visibilityState === 'visible'),
        });
      }
      // A worker that reports its own quality (Windows) supplies the baseline
      // plus encoder/preset; the macOS and Linux workers do not, so the
      // browser's own measurements are the whole picture there.
      const quality = this.snapshot.quality
        ?? { width: 0, height: 0, fps: 0, bitrateBps: 0, droppedFrames: 0, rttMs: 0 };
      const durationMs = Math.max(0, (this.deps.now?.() ?? Date.now()) - this.startedAt);
      if (!inbound) {
        // The pointer counters are the one diagnostic that matters most before
        // there is a picture to measure -- "is anything being sent at all" --
        // so they must not ride along with the quality publish alone.
        this.publish({
          ...traffic,
          durationMs,
          pointerMovesSent: this.pointerMovesSent,
          pointerMovesMirrored: this.pointerMovesMirrored,
          pointerMoveCalls: this.pointerMoveCalls,
          pointerMoveGateRejected: this.pointerMoveGateRejected,
          pointerMoveChannelUnavailable: this.pointerMoveChannelUnavailable,
          pointerMoveBackpressureDrops: this.pointerMoveBackpressureDrops,
          pointerMoveSendFailures: this.pointerMoveSendFailures,
        });
        return;
      }
      const width = typeof inbound.frameWidth === 'number' && Number.isFinite(inbound.frameWidth)
        ? Math.max(1, Math.min(16_384, Math.floor(inbound.frameWidth))) : quality.width;
      const height = typeof inbound.frameHeight === 'number' && Number.isFinite(inbound.frameHeight)
        ? Math.max(1, Math.min(16_384, Math.floor(inbound.frameHeight))) : quality.height;
      const fps = typeof inbound.framesPerSecond === 'number' && Number.isFinite(inbound.framesPerSecond)
        ? Math.max(0, Math.min(240, inbound.framesPerSecond)) : quality.fps;
      const droppedFrames = typeof inbound.framesDropped === 'number' && Number.isSafeInteger(inbound.framesDropped)
        ? Math.max(0, inbound.framesDropped) : quality.droppedFrames;
      let bitrateBps = quality.bitrateBps;
      if (typeof inbound.bytesReceived === 'number' && Number.isSafeInteger(inbound.bytesReceived)
        && typeof inbound.timestamp === 'number' && Number.isFinite(inbound.timestamp)) {
        const now = this.deps.now?.() ?? Date.now();
        const visible = this.deps.isDocumentVisible?.()
          ?? (typeof document === 'undefined' || document.visibilityState === 'visible');
        const streamId = typeof inbound.id === 'string' && inbound.id.length > 0
          ? inbound.id
          : typeof inbound.ssrc === 'number' && Number.isFinite(inbound.ssrc)
            ? `ssrc:${inbound.ssrc}`
            : null;
        const streamReplaced = streamId !== null
          && this.mediaBaselineStreamId !== null
          && streamId !== this.mediaBaselineStreamId;
        const counterRegressed = inbound.bytesReceived < this.mediaBaselineBytesReceived
          || (this.lastMediaBytesReceived !== null && inbound.bytesReceived < this.lastMediaBytesReceived);
        if (streamReplaced || counterRegressed) {
          this.mediaBaselineStreamId = streamId;
          this.mediaBaselineBytesReceived = inbound.bytesReceived;
          this.lastMediaBytesReceived = inbound.bytesReceived;
          this.previousInboundStats = null;
          this.lastMediaProgressAt = visible ? now : null;
        } else if (streamId !== null && this.mediaBaselineStreamId === null) {
          this.mediaBaselineStreamId = streamId;
        }
        if (streamId !== null) this.lastMediaStreamId = streamId;
        if (inbound.bytesReceived > this.mediaBaselineBytesReceived) this.mediaStarted = true;
        if (!visible) {
          this.lastMediaBytesReceived = inbound.bytesReceived;
          this.lastMediaProgressAt = null;
          this.firstMediaWaitStartedAt = null;
        } else if (!this.mediaStarted) {
          // Still waiting for the first byte. `inbound-rtp` exists from the
          // moment the transceiver does, with bytesReceived pinned at 0, so the
          // stall rule would otherwise declare a peer dead while it is still
          // legitimately setting up a relayed path.
          this.firstMediaWaitStartedAt ??= now;
          this.lastMediaBytesReceived = inbound.bytesReceived;
          this.lastMediaProgressAt = now;
          if (now - this.firstMediaWaitStartedAt
            >= REMOTE_DESKTOP_LIMITS.FIRST_MEDIA_TIMEOUT_MS) {
            this.fail(REMOTE_DESKTOP_TERMINAL_REASON.PEER_FAILED);
            return;
          }
        } else if (this.lastMediaBytesReceived === null
          || inbound.bytesReceived !== this.lastMediaBytesReceived
          || this.lastMediaProgressAt === null) {
          // Media is flowing again, so the recovery that got us here is over.
          // The restart budget bounds a single incident; without releasing it
          // on proof of recovery, a long healthy session eventually spends its
          // lifetime allowance and is torn down by its own weak-network guard.
          if (this.lastMediaBytesReceived !== null
            && inbound.bytesReceived > this.lastMediaBytesReceived) {
            this.iceRestartCount = 0;
          }
          this.lastMediaBytesReceived = inbound.bytesReceived;
          this.lastMediaProgressAt = now;
        } else if (now - this.lastMediaProgressAt
          >= REMOTE_DESKTOP_LIMITS.MEDIA_PROGRESS_TIMEOUT_MS) {
          // Some weak paths keep ICE nominally "connected" after media has
          // stopped flowing. Give that black-holed path the same bounded,
          // in-place recovery as an explicit connection-state failure instead
          // of discarding the mounted stream and starting the whole flow over.
          this.lastMediaProgressAt = now;
          await this.restartIce(peer);
          return;
        }
        this.aggregateBytesReceived = Math.max(this.aggregateBytesReceived, inbound.bytesReceived);
        const previous = this.previousInboundStats;
        if (previous && inbound.timestamp > previous.timestamp && inbound.bytesReceived >= previous.bytes) {
          bitrateBps = Math.max(0, Math.min(
            REMOTE_DESKTOP_LIMITS.MAX_VIDEO_BITRATE_BPS,
            Math.round((inbound.bytesReceived - previous.bytes) * 8_000 / (inbound.timestamp - previous.timestamp)),
          ));
        }
        this.previousInboundStats = { bytes: inbound.bytesReceived, timestamp: inbound.timestamp };
        // Average time a frame waited in the playback buffer this interval.
        let jitterBufferMs: number | undefined;
        if (typeof inbound.jitterBufferDelay === 'number' && Number.isFinite(inbound.jitterBufferDelay)
          && typeof inbound.jitterBufferEmittedCount === 'number' && Number.isFinite(inbound.jitterBufferEmittedCount)) {
          const previousBuffer = this.previousJitterBuffer;
          if (previousBuffer && inbound.jitterBufferEmittedCount > previousBuffer.emitted
            && inbound.jitterBufferDelay >= previousBuffer.delay) {
            jitterBufferMs = ((inbound.jitterBufferDelay - previousBuffer.delay)
              / (inbound.jitterBufferEmittedCount - previousBuffer.emitted)) * 1_000;
          }
          this.previousJitterBuffer = { delay: inbound.jitterBufferDelay, emitted: inbound.jitterBufferEmittedCount };
        }
        const prevPlayback = this.previousPlaybackStats;
        const currFreezeCount = typeof inbound.freezeCount === 'number' && Number.isFinite(inbound.freezeCount)
          ? Math.max(0, Math.floor(inbound.freezeCount)) : undefined;
        const currFramesDropped = typeof inbound.framesDropped === 'number' && Number.isFinite(inbound.framesDropped)
          ? Math.max(0, Math.floor(inbound.framesDropped)) : undefined;
        const currFramesDecoded = typeof inbound.framesDecoded === 'number' && Number.isFinite(inbound.framesDecoded)
          ? Math.max(0, Math.floor(inbound.framesDecoded)) : undefined;
        const currDecodeSeconds = typeof inbound.totalDecodeTime === 'number' && Number.isFinite(inbound.totalDecodeTime)
          ? Math.max(0, inbound.totalDecodeTime) : undefined;
        const freezeDelta = prevPlayback?.freezeCount !== undefined && currFreezeCount !== undefined
          && currFreezeCount >= prevPlayback.freezeCount
          ? currFreezeCount - prevPlayback.freezeCount
          : undefined;
        const droppedDelta = prevPlayback?.framesDropped !== undefined && currFramesDropped !== undefined
          && currFramesDropped >= prevPlayback.framesDropped
          ? currFramesDropped - prevPlayback.framesDropped
          : undefined;
        let decodeMsPerFrame: number | undefined;
        if (prevPlayback?.framesDecoded !== undefined && prevPlayback?.totalDecodeTimeSeconds !== undefined
          && currFramesDecoded !== undefined && currDecodeSeconds !== undefined
          && currFramesDecoded - prevPlayback.framesDecoded >= LATENCY_GUARD.MIN_DECODED_FRAMES_PER_SAMPLE
          && currDecodeSeconds >= prevPlayback.totalDecodeTimeSeconds) {
          decodeMsPerFrame = ((currDecodeSeconds - prevPlayback.totalDecodeTimeSeconds)
            / (currFramesDecoded - prevPlayback.framesDecoded)) * 1_000;
        }
        this.previousPlaybackStats = {
          freezeCount: currFreezeCount,
          framesDropped: currFramesDropped,
          framesDecoded: currFramesDecoded,
          totalDecodeTimeSeconds: currDecodeSeconds,
        };
        if (visible && this.mediaStarted) {
          this.observeLatency({
            rttMs,
            jitterBufferMs,
            bitrateBps,
            fps,
            freezeDelta,
            droppedDelta,
            decodeMsPerFrame,
          });
        }
      }
      this.publish({
        ...traffic,
        pointerMovesSent: this.pointerMovesSent,
        pointerMovesMirrored: this.pointerMovesMirrored,
        pointerMoveCalls: this.pointerMoveCalls,
        pointerMoveGateRejected: this.pointerMoveGateRejected,
        pointerMoveChannelUnavailable: this.pointerMoveChannelUnavailable,
        pointerMoveBackpressureDrops: this.pointerMoveBackpressureDrops,
        pointerMoveSendFailures: this.pointerMoveSendFailures,
        durationMs,
        // Browser-only measurements start once the first frame has a size;
        // before that there is nothing meaningful to show ("0x0 · 0 FPS").
        ...(this.snapshot.quality || width > 0 ? {
          quality: {
            ...quality,
            width,
            height,
            fps,
            bitrateBps,
            droppedFrames,
            ...(rttMs === undefined ? {} : { rttMs }),
          },
        } : {}),
      });
    } catch {
      // Stats are diagnostics only and never change media/input authority.
    } finally {
      this.statsInFlight = false;
    }
  }

  private decodeMonitor = new DecodeTimeMonitor();

  private decodeFallbackStore(): DecodeFallbackStore | null {
    return this.deps.decodeFallbackStore !== undefined
      ? this.deps.decodeFallbackStore
      : browserDecodeFallbackStore();
  }

  /** VP9/VP8 that this browser decodes slowly is remembered for the NEXT offer. */
  private observeDecodeTime(
    entries: ReadonlyArray<Record<string, unknown>>,
    inbound: Record<string, unknown>,
  ): void {
    const store = this.decodeFallbackStore();
    if (!store) return;
    const codecId = inbound.codecId;
    const codec = typeof codecId === 'string'
      ? entries.find((value) => value.type === 'codec' && value.id === codecId)
      : undefined;
    const number = (value: unknown): number | undefined =>
      typeof value === 'number' && Number.isFinite(value) ? value : undefined;
    const verdict = this.decodeMonitor.observe({
      visible: this.deps.isDocumentVisible?.()
        ?? (typeof document === 'undefined' || document.visibilityState === 'visible'),
      mimeType: typeof codec?.mimeType === 'string' ? codec.mimeType : undefined,
      framesDecoded: number(inbound.framesDecoded),
      totalDecodeTimeSeconds: number(inbound.totalDecodeTime),
    });
    if (verdict === 'slow') markPreferH264(store, this.deps.now?.() ?? Date.now());
  }

  private applyPeerIceServers(
    peer: RTCPeerConnection,
    iceServers: Parameters<typeof toWebRtcIceServers>[0],
  ): void {
    const currentConfig = typeof peer.getConfiguration === 'function' ? peer.getConfiguration() : undefined;
    peer.setConfiguration({
      ...(this.peerBaseConfig ?? {}),
      ...(currentConfig ?? {}),
      iceServers: toWebRtcIceServers(iceServers),
    });
  }

  private isPeerNegotiationBusy(peer: RTCPeerConnection): boolean {
    return this.signalingDisconnectedAt !== null
      || this.reconcilingSignalingResume
      || this.offerInFlight
      || this.renegotiating
      || this.awaitingAnswer
      || this.iceRestartInFlight
      || peer.signalingState !== 'stable';
  }

  private async restartIce(peer: RTCPeerConnection): Promise<void> {
    if (this.reconcilingSignalingResume) {
      this.pendingIceRestart = true;
      return;
    }
    if (this.iceRestartInFlight || this.offerInFlight || this.renegotiating) return;
    if (!this.signaling.isOpen() || this.signalingDisconnectedAt !== null) {
      this.pendingIceRestart = true;
      this.releaseAll();
      this.workerInputEnabled = false;
      this.publish({ state: REMOTE_DESKTOP_STATE.RECONNECTING, inputEnabled: false, unlockEnabled: false });
      return;
    }
    if (this.stopped || this.peer !== peer || !this.authorityReady()
      || this.iceRestartCount >= REMOTE_DESKTOP_LIMITS.MAX_ICE_RESTARTS
      || this.expiresAt <= (this.deps.now?.() ?? Date.now())) {
      this.fail(REMOTE_DESKTOP_TERMINAL_REASON.PEER_FAILED);
      return;
    }
    const signalingEpoch = this.signalingEpoch;
    const offerId = ++this.activeOfferId;
    this.negotiationSignalingEpoch = signalingEpoch;
    this.iceRestartInFlight = true;
    this.offerInFlight = true;
    this.iceRestartCount++;
    // An ICE restart re-gathers a whole new candidate generation, just like
    // `renegotiate()`. The flood cap bounds one negotiation, so it has to be
    // rezeroed here too; counting across generations turns a recovering peer
    // into a protocol_error.
    this.localIceCandidates = 0;
    this.remoteIceCandidates = 0;
    this.retireRemoteIceGeneration();
    this.pendingRemoteCandidates.clear();
    this.pendingRemoteCandidateKeys.clear();
    this.releaseAll();
    this.workerInputEnabled = false;
    this.layoutTransitionSnapshot = null;
    this.clearLayoutTransitionTimer();
    this.requirePresentedFrameForCurrentTopology();
    this.publish({
      state: REMOTE_DESKTOP_STATE.RECONNECTING,
      inputEnabled: false,
      unlockEnabled: false,
      reconnectCount: this.iceRestartCount,
    });
    try {
      const sdp = await this.createAndCommitLocalOffer(peer, { iceRestart: true }, signalingEpoch);
      if (this.stopped || this.peer !== peer || !this.authorityReady()) return;
      if (this.signalingEpoch !== signalingEpoch || this.activeOfferId !== offerId) {
        this.pendingIceRestart = true;
        return;
      }
      if (!sdp) throw new Error('missing_restart_sdp');
      this.awaitingAnswer = true;
      if (!this.signaling.send({
        type: REMOTE_DESKTOP_MSG.OFFER,
        ...this.authorityFields(),
        sdp,
      })) throw new Error('restart_signal_failed');
      this.clearStartTimer();
      this.startTimer = setTimeout(
        () => this.fail(REMOTE_DESKTOP_TERMINAL_REASON.NEGOTIATION_TIMEOUT),
        START_TIMEOUT_MS,
      );
    } catch {
      if (this.signalingEpoch !== signalingEpoch || this.activeOfferId !== offerId) {
        this.pendingIceRestart = true;
        return;
      }
      this.fail(REMOTE_DESKTOP_TERMINAL_REASON.PEER_FAILED);
    } finally {
      if (this.activeOfferId === offerId) {
        this.offerInFlight = false;
      }
    }
  }

  /**
   * Commit the browser's exact unmodified createOffer() result locally so
   * RFC 9429 §5.4-5.5 / WebRTC-NoSdpMangleReject never fail setLocalDescription,
   * then add stereo=1 only on the outgoing signaling SDP copy for the worker.
   */
  private async createAndCommitLocalOffer(
    peer: RTCPeerConnection,
    options?: RTCOfferOptions,
    expectedSignalingEpoch?: number,
  ): Promise<string | null> {
    const offer = await peer.createOffer(options);
    if (this.stopped
      || this.peer !== peer
      || !this.authorityReady()
      || (expectedSignalingEpoch !== undefined && this.signalingEpoch !== expectedSignalingEpoch)) {
      return null;
    }
    await peer.setLocalDescription(offer);
    if (this.stopped
      || this.peer !== peer
      || !this.authorityReady()
      || (expectedSignalingEpoch !== undefined && this.signalingEpoch !== expectedSignalingEpoch)) {
      return null;
    }
    const localSdp = peer.localDescription?.sdp;
    if (!localSdp) return null;
    return mungeOpusStereoOfferSdp(localSdp);
  }

  private remoteCandidateKey(candidate: RTCIceCandidateInit): string {
    // A client instance owns one authenticated session; include that session
    // identity explicitly so keys cannot cross a reused authority. Generation
    // is represented by the applied-vs-retired sets below.
    return `${this.sessionId ?? ''}\u0000${candidate.sdpMid ?? ''}\u0000${candidate.sdpMLineIndex ?? ''}\u0000${candidate.candidate ?? ''}`;
  }

  private retireRemoteIceGeneration(): void {
    for (const key of this.appliedRemoteCandidateKeys) this.retiredRemoteCandidateKeys.add(key);
    this.appliedRemoteCandidateKeys.clear();
    // Keep the stale-key memory bounded with the wire candidate cap.
    while (this.retiredRemoteCandidateKeys.size > REMOTE_DESKTOP_LIMITS.MAX_ICE_CANDIDATES) {
      const oldest = this.retiredRemoteCandidateKeys.values().next().value as string | undefined;
      if (oldest === undefined) break;
      this.retiredRemoteCandidateKeys.delete(oldest);
    }
  }

  private async applyRemoteIceCandidate(
    peer: RTCPeerConnection,
    candidate: RTCIceCandidateInit,
    key: string,
  ): Promise<void> {
    if (this.appliedRemoteCandidateKeys.has(key)) return;
    if (this.retiredRemoteCandidateKeys.has(key)) {
      await this.recoverRemoteIceFailure(peer);
      return;
    }
    try {
      await peer.addIceCandidate(candidate);
      this.appliedRemoteCandidateKeys.add(key);
    } catch {
      // An unknown candidate rejection is not evidence of a stale relay. Keep
      // strict protocol semantics for malformed/mismatched candidates.
      this.fail(REMOTE_DESKTOP_TERMINAL_REASON.PROTOCOL_ERROR);
    }
  }

  /**
   * Recover a WebRTC candidate application failure without weakening wire
   * validation. The signaling frame has already passed the strict protocol
   * parser; only the browser's peer state rejected it (typically a stale or
   * duplicate candidate relayed to one shared viewer). A restart is bounded
   * by the existing ICE-restart budget and reports peer_failed when exhausted.
   */
  private async recoverRemoteIceFailure(peer: RTCPeerConnection): Promise<void> {
    if (this.stopped || this.peer !== peer || this.iceRestartInFlight) return;
    await this.restartIce(peer);
  }

  private handleSignalingClose(): void {
    if (this.stopped) return;
    // A socket can close after connect() resolved but before RESUMED arrives.
    // Release the in-flight latch so that close itself schedules the next
    // bounded attempt rather than stranding the session in reconnecting.
    this.signalingReconnectInFlight = false;
    if (!this.authorityReady() || !this.peer) {
      this.fail(REMOTE_DESKTOP_TERMINAL_REASON.BROWSER_DISCONNECTED);
      return;
    }
    const now = this.deps.now?.() ?? Date.now();
    this.signalingDisconnectedAt ??= now;
    if (this.snapshot.state === REMOTE_DESKTOP_STATE.DIRECT
      || this.snapshot.state === REMOTE_DESKTOP_STATE.RELAYED) {
      this.signalingStableState = this.snapshot.state;
    }
    this.clearStartTimer();
    const directPeerHealthy = this.peer.connectionState === 'connected' && this.channelsReady;
    if (!directPeerHealthy) {
      this.releaseAll();
      this.workerInputEnabled = false;
      this.clearInputAck();
      this.clearPendingPaste();
    }
    if (this.peer.connectionState !== 'connected' || this.iceRestartInFlight || this.renegotiating) {
      this.pendingIceRestart = true;
    }
    // Advance the signaling generation so any offer awaiting an ANSWER on the closed
    // WebSocket is treated as interrupted rather than wedging post-RESUMED restarts.
    this.signalingEpoch += 1;
    this.activeOfferId += 1;
    this.activeRenegotiateId += 1;
    this.offerInFlight = false;
    this.renegotiating = false;
    this.iceRestartInFlight = false;
    this.awaitingAnswer = false;
    this.reconcilingSignalingResume = false;
    this.publish({
      ...(this.signalingStableState === null
        ? { state: REMOTE_DESKTOP_STATE.RECONNECTING }
        : {}),
      ...(directPeerHealthy ? {} : { inputEnabled: false, unlockEnabled: false }),
      reconnectCount: this.signalingReconnectAttempts + 1,
    });
    this.scheduleSignalingReconnect();
  }

  private scheduleSignalingReconnect(): void {
    if (this.stopped || this.signalingReconnectTimer || this.signalingReconnectInFlight) return;
    const now = this.deps.now?.() ?? Date.now();
    const disconnectedAt = this.signalingDisconnectedAt ?? now;
    const elapsed = now - disconnectedAt;
    if (elapsed >= REMOTE_DESKTOP_LIMITS.SIGNALING_RECONNECT_GRACE_MS
      || this.signalingReconnectAttempts >= REMOTE_DESKTOP_LIMITS.MAX_SIGNALING_RECONNECT_ATTEMPTS
      || this.expiresAt <= now) {
      this.fail(REMOTE_DESKTOP_TERMINAL_REASON.BROWSER_DISCONNECTED);
      return;
    }
    const backoff = REMOTE_DESKTOP_LIMITS.SIGNALING_RECONNECT_BACKOFF_MS
      * (2 ** this.signalingReconnectAttempts);
    const remaining = REMOTE_DESKTOP_LIMITS.SIGNALING_RECONNECT_GRACE_MS - elapsed;
    this.signalingReconnectTimer = setTimeout(() => {
      this.signalingReconnectTimer = null;
      void this.resumeSignaling();
    }, Math.min(
      backoff,
      REMOTE_DESKTOP_LIMITS.SIGNALING_RECONNECT_MAX_BACKOFF_MS,
      remaining,
    ));
  }

  private async resumeSignaling(): Promise<void> {
    if (this.stopped || this.signalingReconnectInFlight || !this.authorityReady()) return;
    this.signalingReconnectInFlight = true;
    this.signalingReconnectAttempts += 1;
    try {
      await this.signaling.connect(
        this.serverId,
        (value) => {
          void this.handleServer(value).catch(() => {
            this.fail(REMOTE_DESKTOP_TERMINAL_REASON.PROTOCOL_ERROR);
          });
        },
        () => this.handleSignalingClose(),
        this.hooks.onDaemonReconnected,
        true,
      );
      if (!this.signaling.send({
        type: REMOTE_DESKTOP_MSG.RESUME,
        protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
        ...this.authorityFields(),
      })) throw new Error('resume_signal_failed');
      this.signalingReconnectInFlight = false;
      const now = this.deps.now?.() ?? Date.now();
      const elapsed = now - (this.signalingDisconnectedAt ?? now);
      this.clearStartTimer();
      this.startTimer = setTimeout(
        () => {
          this.startTimer = null;
          this.signaling.close();
          this.signalingReconnectInFlight = false;
          this.scheduleSignalingReconnect();
        },
        Math.max(1, Math.min(
          REMOTE_DESKTOP_LIMITS.SIGNALING_RECONNECT_ATTEMPT_TIMEOUT_MS,
          REMOTE_DESKTOP_LIMITS.SIGNALING_RECONNECT_GRACE_MS - elapsed,
        )),
      );
    } catch {
      this.signalingReconnectInFlight = false;
      this.scheduleSignalingReconnect();
    }
  }

  /**
   * Something this viewer holds changed: say what it holds soon. Throttled, not
   * debounced, so continuous typing still declares at least once per settle
   * period.
   */
  private noteHeldInputChanged(): void {
    if (this.stopped || this.heldInputSettleTimer) return;
    this.heldInputSettleTimer = setTimeout(() => {
      this.heldInputSettleTimer = null;
      this.declareHeldInput();
    }, REMOTE_DESKTOP_HELD_INPUT.SETTLE_MS);
  }

  /**
   * Tell the worker exactly which keys and buttons this viewer holds. The worker
   * releases whatever it holds that is not listed (and was pressed before this
   * declaration), which heals a key-up that was lost on the way and that this
   * viewer has therefore forgotten. Unacknowledged on purpose: an unanswered
   * declaration must never fail the session, and an older worker simply drops
   * the unknown message.
   */
  private declareHeldInput(): void {
    this.clearHeldInputTimers();
    if (this.stopped || !this.sessionId
      || this.snapshot.mode !== REMOTE_DESKTOP_ACCESS_MODE.CONTROL
      || this.snapshot.inputEpoch <= 0) return;
    // A held code the wire cannot express must never turn into "not held": the
    // worker would release a key the operator is still pressing.
    const keys = [...this.pressedCodes].sort();
    if (keys.length > REMOTE_DESKTOP_LIMITS.HELD_INPUT_KEYS) return;
    const sent = this.sendReliablePointerSync({
      type: REMOTE_DESKTOP_DATA_MSG.HELD_INPUT,
      ...this.inputBase(),
      keys: keys.join(','),
      buttons: [...this.pressedButtons].sort().join(','),
    });
    // Keep declaring while anything is held (a long drag with Shift down), and
    // retry a declaration that could not be sent.
    if (!sent || this.pressedCodes.size > 0 || this.pressedButtons.size > 0) {
      this.heldInputRefreshTimer = setTimeout(() => {
        this.heldInputRefreshTimer = null;
        this.declareHeldInput();
      }, REMOTE_DESKTOP_HELD_INPUT.REFRESH_MS);
    }
  }

  private clearHeldInputTimers(): void {
    if (this.heldInputSettleTimer) clearTimeout(this.heldInputSettleTimer);
    if (this.heldInputRefreshTimer) clearTimeout(this.heldInputRefreshTimer);
    this.heldInputSettleTimer = null;
    this.heldInputRefreshTimer = null;
  }

  private inputBase() {
    return {
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      sessionId: this.sessionId ?? 'invalid_session',
      sequence: this.sequence++,
      layoutRevision: this.snapshot.layoutRevision,
      inputEpoch: this.snapshot.inputEpoch,
    };
  }

  private sendControl(message: object, trackInputAck = true): boolean {
    return this.sendData(this.controlChannel, message, true, trackInputAck);
  }

  private sendKeyTransition(code: string, key: string, down: boolean, repeat: boolean): boolean {
    const sent = this.sendKeyboard({
      type: REMOTE_DESKTOP_DATA_MSG.KEYBOARD,
      ...this.inputBase(),
      kind: down ? REMOTE_DESKTOP_KEYBOARD_KIND.KEY_DOWN : REMOTE_DESKTOP_KEYBOARD_KIND.KEY_UP,
      code,
      key: key.slice(0, REMOTE_DESKTOP_LIMITS.KEY_VALUE_BYTES),
      repeat,
    });
    if (sent) {
      if (down) this.pressedCodes.add(code);
      else this.pressedCodes.delete(code);
      this.noteHeldInputChanged();
    }
    return sent;
  }

  /**
   * Reconcile the browser's authoritative modifier flags with the keys that
   * this viewer has actually sent to the worker. Browsers may swallow a
   * modifier key-up when a window/tab loses focus (notably Command shortcuts
   * on macOS), so the next event is the first reliable opportunity to heal the
   * remote state without disturbing modifiers that are still physically held.
   */
  reconcileModifiers(
    modifiers: Partial<Record<RemoteDesktopModifierKind, boolean>>,
    exceptCode?: string,
  ): void {
    if (!this.canSendInput()) return;
    for (const code of [...this.pressedCodes]) {
      const kind = remoteDesktopModifierKind(code);
      if (!kind || code === exceptCode || modifiers[kind] !== false) continue;
      this.sendKeyTransition(code, REMOTE_DESKTOP_MODIFIER_KEY[kind], false, false);
    }
    // A modifier a translated chord or a paste lifted on the remote goes back
    // down before the next key -- but only while the operator still holds it.
    // If its key-up was swallowed, restoring it would press a modifier nobody
    // holds and turn the next letter into a shortcut.
    for (const code of [...this.liftedModifiers]) {
      const kind = remoteDesktopModifierKind(code);
      if (kind && code !== exceptCode && modifiers[kind] === false) this.liftedModifiers.delete(code);
    }
    if (modifiers.meta === false) {
      for (const [code, key] of [...this.pressedWhileMeta]) {
        if (code === exceptCode || !this.pressedCodes.has(code)) {
          this.pressedWhileMeta.delete(code);
          continue;
        }
        if (this.sendKeyTransition(code, key, false, false)) {
          this.pressedWhileMeta.delete(code);
        }
      }
    }
  }

  private heldModifierKinds(): Set<RemoteDesktopModifierKind> {
    const kinds = new Set<RemoteDesktopModifierKind>();
    for (const code of this.pressedCodes) {
      const kind = remoteDesktopModifierKind(code);
      if (kind) kinds.add(kind);
    }
    return kinds;
  }

  /** Release every held modifier `keep` refuses, remembering it as lifted. */
  private liftHeldModifiers(keep: (kind: RemoteDesktopModifierKind) => boolean): boolean {
    for (const code of [...this.pressedCodes]) {
      const kind = remoteDesktopModifierKind(code);
      if (!kind || keep(kind)) continue;
      if (!this.sendKeyTransition(code, REMOTE_DESKTOP_MODIFIER_KEY[kind], false, false)) return false;
      this.liftedModifiers.add(code);
    }
    return true;
  }

  private restoreLiftedModifiers(): boolean {
    for (const code of [...this.liftedModifiers]) {
      const kind = remoteDesktopModifierKind(code);
      if (kind && !this.sendKeyTransition(code, REMOTE_DESKTOP_MODIFIER_KEY[kind], true, false)) return false;
      this.liftedModifiers.delete(code);
    }
    return true;
  }

  /** A chord that could not be delivered whole must not leave anything held. */
  private abandonTap(): false {
    this.releaseAll();
    return false;
  }

  private sendKeyboard(message: object): boolean {
    return this.sendData(this.keyboardChannel, message, true);
  }

  private sendPointer(message: object): boolean {
    return this.sendData(this.pointerChannel, message, false);
  }

  private sendReliablePointerSync(message: object): boolean {
    if (!isOpen(this.controlChannel)
      || this.controlChannel.bufferedAmount > DATA_BUFFER_HIGH_WATER_BYTES) return false;
    return this.sendData(this.controlChannel, message, false);
  }

  private sendData(
    channel: RTCDataChannel | null,
    message: object,
    reliableTransition: boolean,
    trackInputAck = true,
  ): boolean {
    if (!isOpen(channel)) return false;
    if (reliableTransition && channel.bufferedAmount > DATA_BUFFER_HIGH_WATER_BYTES) {
      this.fail(REMOTE_DESKTOP_TERMINAL_REASON.PROTOCOL_ERROR);
      return false;
    }
    const parsed = validateRemoteDesktopDataMessage(message);
    if (!parsed.ok) return false;
    try {
      channel.send(JSON.stringify(parsed.value));
    } catch {
      // A failed key/button-up must not clear the local pressed-state ledger.
      // The caller can retry it, while teardown still has RELEASE_ALL as the
      // authoritative last line of defence against stuck remote input.
      return false;
    }
    if (trackInputAck && reliableTransition && (
      parsed.value.type === REMOTE_DESKTOP_DATA_MSG.KEYBOARD
      || parsed.value.type === REMOTE_DESKTOP_DATA_MSG.RELEASE_ALL
      || (parsed.value.type === REMOTE_DESKTOP_DATA_MSG.POINTER
        && (parsed.value.kind === REMOTE_DESKTOP_POINTER_KIND.BUTTON_DOWN
          || parsed.value.kind === REMOTE_DESKTOP_POINTER_KIND.BUTTON_UP
          || parsed.value.kind === REMOTE_DESKTOP_POINTER_KIND.BUTTON_CLICK))
    )) {
      this.pendingInputAckSequence = parsed.value.sequence;
      if (this.inputAckTimer) clearTimeout(this.inputAckTimer);
      this.inputAckTimer = setTimeout(() => {
        this.inputAckTimer = null;
        if (this.pendingInputAckSequence !== null) {
          // A delayed ACK is not permission to replay a non-idempotent input.
          // Release the native ledger and keep the authorized peer alive when
          // this is an already-established session; initial negotiation still
          // fails closed below its existing startup timeout.
          const established = this.signalingStableState !== null
            || this.snapshot.state === REMOTE_DESKTOP_STATE.DIRECT
            || this.snapshot.state === REMOTE_DESKTOP_STATE.RELAYED;
          if (established) this.releaseAll();
          else this.fail(REMOTE_DESKTOP_TERMINAL_REASON.PEER_FAILED);
        }
      }, INPUT_ACK_TIMEOUT_MS);
    }
    return true;
  }

  private canSendInput(): boolean {
    return !this.stopped
      && this.snapshot.mode === REMOTE_DESKTOP_ACCESS_MODE.CONTROL
      && this.snapshot.inputEnabled
      && this.snapshot.inputEpoch > 0
      && this.expiresAt > (this.deps.now?.() ?? Date.now());
  }

  private clearInputAck(): void {
    if (this.inputAckTimer) clearTimeout(this.inputAckTimer);
    this.inputAckTimer = null;
    this.pendingInputAckSequence = null;
  }

  private matchesAuthority(message: RemoteDesktopServerMessage): boolean {
    if (message.type === REMOTE_DESKTOP_MSG.BOOTSTRAP_REDEEMED
      || message.type === REMOTE_DESKTOP_MSG.ERROR
      || message.type === REMOTE_DESKTOP_MSG.AUTHORIZED) return false;
    return message.sessionId === this.sessionId && message.capability === this.capability;
  }

  private authorityReady(): boolean {
    return Boolean(this.requestId && this.sessionId && this.capability && this.daemonGeneration > 0);
  }

  private authorityFields() {
    return {
      requestId: this.requestId!,
      sessionId: this.sessionId!,
      capability: this.capability!,
    };
  }

  private publish(patch: Partial<RemoteDesktopSnapshot>): void {
    if (!snapshotPatchChanged(this.snapshot, patch)) return;
    const inputBecameEnabled = patch.inputEnabled === true && !this.snapshot.inputEnabled;
    this.snapshot = { ...this.snapshot, ...patch };
    // A new route (control channel reopened, session started, input re-enabled)
    // may face a worker that still holds keys from before: baseline it.
    if (inputBecameEnabled) {
      this.noteHeldInputChanged();
      this.flushClipboardSync();
    }
    this.hooks.onSnapshot(this.snapshot);
  }

  private fail(reason: string, retryable?: boolean): void {
    if (this.stopped) return;
    this.publish({
      state: REMOTE_DESKTOP_STATE.FAILED,
      error: reason,
      inputEnabled: false,
      unlockEnabled: false,
      ...(retryable === undefined ? {} : { retryable }),
    });
    this.teardown(reason);
  }

  private teardown(reason: string): void {
    if (this.stopped) return;
    this.stopped = true;
    this.clearStartTimer();
    this.clearSignalingReconnectTimer();
    this.signalingReconnectInFlight = false;
    this.signalingDisconnectedAt = null;
    this.pendingIceRestart = false;
    this.offerInFlight = false;
    this.renegotiating = false;
    this.iceRestartInFlight = false;
    this.awaitingAnswer = false;
    this.activeOfferId += 1;
    this.activeRenegotiateId += 1;
    this.signalingEpoch += 1;
    this.negotiationSignalingEpoch = null;
    this.reconcilingSignalingResume = false;
    this.peerBaseConfig = null;
    this.releaseAll();
    this.clearHeldInputTimers();
    try { this.controlChannel?.close(); } catch { /* closed */ }
    try { this.keyboardChannel?.close(); } catch { /* closed */ }
    try { this.pointerChannel?.close(); } catch { /* closed */ }
    try { this.peer?.close(); } catch { /* closed */ }
    this.controlChannel = null;
    this.keyboardChannel = null;
    this.pointerChannel = null;
    this.peer = null;
    this.diagnosticTrackCleanup?.();
    this.diagnosticTrackCleanup = null;
    this.audioTrackCleanup?.();
    this.audioTrackCleanup = null;
    this.channelsReady = false;
    this.workerInputEnabled = false;
    this.clearPointerDeliveryState();
    if (this.statsTimer) clearInterval(this.statsTimer);
    this.statsTimer = null;
    this.visibilityListenerCleanup?.();
    this.visibilityListenerCleanup = null;
    this.lastStatsPollAt = Number.NEGATIVE_INFINITY;
    if (this.dataKeepaliveTimer) clearInterval(this.dataKeepaliveTimer);
    this.dataKeepaliveTimer = null;
    this.clearDisconnectTimer();
    this.previousInboundStats = null;
    this.previousJitterBuffer = null;
    this.previousPlaybackStats = null;
    this.latencyBaselineRttMs = null;
    this.lastMediaBytesReceived = null;
    this.lastMediaStreamId = null;
    this.mediaBaselineBytesReceived = 0;
    this.mediaBaselineStreamId = null;
    this.lastMediaProgressAt = null;
    this.clearInputAck();
    this.layoutTransitionSnapshot = null;
    this.clearLayoutTransitionTimer();
    for (const pending of this.pendingClipboardRequests.values()) {
      clearTimeout(pending.timer);
      pending.resolve(null);
    }
    this.pendingClipboardRequests.clear();
    this.pendingPresentedFrame = null;
    this.presentedLayoutRevision = 0;
    this.presentedDisplayId = null;
    this.lastPresentedFrame = null;
    this.signaling.close();
    this.capability = null;
    this.publish({
      state: reason === REMOTE_DESKTOP_TERMINAL_REASON.STOPPED_BY_CONTROLLER
        || reason === REMOTE_DESKTOP_TERMINAL_REASON.STOPPED_BY_LOCAL_USER
        ? REMOTE_DESKTOP_STATE.STOPPED
        : REMOTE_DESKTOP_STATE.FAILED,
      inputEnabled: false,
      unlockEnabled: false,
      stream: null,
      audioStream: null,
      audioEnabled: false,
      terminalReason: reason,
      // These fields only ever arrive on a live STATUS message, and no more
      // of those are coming once the session is torn down -- publish() only
      // merges the given keys, so leaving them out keeps whatever was last
      // observed on the wire instead of reflecting that nobody is connected
      // any more. Concretely: the "N viewing" footer kept reporting the last
      // real viewer/controller count forever after Stop, on every platform,
      // because this patch never zeroed it.
      viewerCount: 0,
      controllerCount: 0,
      route: undefined,
      quality: undefined,
      encoder: undefined,
      signInScreen: false,
      unlockAvailable: false,
      inputBlocked: undefined,
      kvmTargetOs: undefined,
    });
  }

  private clearPointerDeliveryState(): void {
    this.pendingPointerMove = null;
    this.pointerBackpressureWaiting = false;
    this.nextPointerRetryAt = Number.NEGATIVE_INFINITY;
    this.pointerRetryBackoffMs = POINTER_RELIABLE_SYNC_INTERVAL_MS;
    this.clearPointerFallbackTimer();
    if (this.pointerFrame !== null) {
      const cancel = this.deps.cancelAnimationFrame
        ?? (typeof globalThis.cancelAnimationFrame === 'function' ? globalThis.cancelAnimationFrame : null);
      try { cancel?.(this.pointerFrame); } catch { /* ignore */ }
      this.pointerFrame = null;
    }
  }

  private finishConnectedPeer(peer: RTCPeerConnection): void {
    this.clearDisconnectTimer();
    this.seamlessHandover = false;
    this.iceRestartInFlight = false;
    this.startStats(peer);
  }

  private clearStartTimer(): void {
    if (this.startTimer) clearTimeout(this.startTimer);
    this.startTimer = null;
  }

  private clearDisconnectTimer(): void {
    if (this.disconnectTimer) clearTimeout(this.disconnectTimer);
    this.disconnectTimer = null;
  }

  private clearSignalingReconnectTimer(): void {
    if (this.signalingReconnectTimer) clearTimeout(this.signalingReconnectTimer);
    this.signalingReconnectTimer = null;
  }

  private beginLayoutTransition(): void {
    this.layoutTransitionSnapshot ??= {
      state: this.snapshot.state,
      presentedLayoutRevision: this.presentedLayoutRevision,
      presentedDisplayId: this.presentedDisplayId,
      pendingPresentedFrame: this.pendingPresentedFrame,
      lastPresentedFrame: this.lastPresentedFrame,
      workerInputEnabled: this.workerInputEnabled,
      mediaStarted: this.mediaStarted,
      firstMediaWaitStartedAt: this.firstMediaWaitStartedAt,
      lastMediaProgressAt: this.lastMediaProgressAt,
      mediaBaselineBytesReceived: this.mediaBaselineBytesReceived,
      mediaBaselineStreamId: this.mediaBaselineStreamId,
    };
    this.clearPointerDeliveryState();
    this.workerInputEnabled = false;
    this.pendingPresentedFrame = null;
    this.presentedLayoutRevision = 0;
    this.presentedDisplayId = null;
    // Do not wipe `lastPresentedFrame` until a new layoutRevision arrives in
    // DISPLAY_TOPOLOGY; a rejected transition restores the pre-transition state
    // and static desktops rely on the cached frame to re-enable input.
    // The picture legitimately stops while the new layout is built, so the
    // stall rule — which exists for media that died — must not be the thing
    // that judges it. This is a first frame again, bounded by the transition
    // budget below.
    this.mediaBaselineBytesReceived = this.lastMediaBytesReceived ?? 0;
    this.mediaBaselineStreamId = this.lastMediaStreamId;
    this.mediaStarted = false;
    this.firstMediaWaitStartedAt = null;
    this.lastMediaProgressAt = null;
    this.clearLayoutTransitionTimer();
    this.layoutTransitionTimer = setTimeout(() => {
      this.layoutTransitionTimer = null;
      if (!this.stopped) this.fail(REMOTE_DESKTOP_TERMINAL_REASON.PEER_FAILED);
    }, LAYOUT_TRANSITION_TIMEOUT_MS);
    this.publish({
      state: REMOTE_DESKTOP_STATE.SWITCHING_DISPLAY,
      inputEnabled: false,
    });
  }

  private restoreLayoutTransition(): void {
    const saved = this.layoutTransitionSnapshot;
    this.layoutTransitionSnapshot = null;
    this.clearLayoutTransitionTimer();
    if (!saved) return;
    this.presentedLayoutRevision = saved.presentedLayoutRevision;
    this.presentedDisplayId = saved.presentedDisplayId;
    this.pendingPresentedFrame = saved.pendingPresentedFrame;
    this.lastPresentedFrame = saved.lastPresentedFrame;
    this.workerInputEnabled = saved.workerInputEnabled;
    this.mediaStarted = saved.mediaStarted;
    this.firstMediaWaitStartedAt = saved.firstMediaWaitStartedAt;
    this.lastMediaProgressAt = saved.lastMediaProgressAt;
    this.mediaBaselineBytesReceived = saved.mediaBaselineBytesReceived;
    this.mediaBaselineStreamId = saved.mediaBaselineStreamId;
    this.publish({
      state: saved.state,
      inputEnabled: this.channelsReady
        && this.workerInputEnabled
        && this.snapshot.mode === REMOTE_DESKTOP_ACCESS_MODE.CONTROL,
    });
  }

  private requirePresentedFrameForCurrentTopology(): void {
    this.presentedLayoutRevision = 0;
    this.presentedDisplayId = null;
    const selected = this.snapshot.displays.find((display) => (
      display.id === this.snapshot.selectedDisplayId && display.available
    ));
    this.pendingPresentedFrame = selected ? {
      layoutRevision: this.snapshot.layoutRevision,
      displayId: selected.id,
      displayWidth: selected.width,
      displayHeight: selected.height,
    } : null;
  }

  private clearLayoutTransitionTimer(): void {
    if (this.layoutTransitionTimer) clearTimeout(this.layoutTransitionTimer);
    this.layoutTransitionTimer = null;
  }
}
