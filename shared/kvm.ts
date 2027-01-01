import {
  KVM_TARGET_OS,
  KVM_TARGET_OS_VALUES,
  isKvmTargetOs,
  type KvmTargetOs,
} from './remote-desktop-contract-primitives.js';

export { KVM_TARGET_OS, KVM_TARGET_OS_VALUES, isKvmTargetOs, type KvmTargetOs };

/**
 * Shared generic AIKVM wire protocol, capability constants, backend identifiers,
 * bounds, and validation helpers shared by edge nodes, server, and web UI.
 */

export const KVM_CAPABILITY = {
  AIKVM: 'kvm.aikvm.v1',
  VIDEO_MJPEG: 'kvm.video.mjpeg.v1',
  VIDEO_H264: 'kvm.video.h264.v1',
  HID: 'kvm.hid.v1',
  MSD: 'kvm.msd.v1',
  ATX: 'kvm.atx.v1',
} as const;

export type KvmCapability = typeof KVM_CAPABILITY[keyof typeof KVM_CAPABILITY];

export const KVM_CAPABILITIES = [
  KVM_CAPABILITY.AIKVM,
  KVM_CAPABILITY.VIDEO_MJPEG,
  KVM_CAPABILITY.VIDEO_H264,
  KVM_CAPABILITY.HID,
  KVM_CAPABILITY.MSD,
  KVM_CAPABILITY.ATX,
] as const;

export const KVM_BACKEND = {
  AUTO: 'auto',
  KVMD: 'kvmd',
  ONEKVM: 'onekvm',
  PIKVM: 'pikvm',
  BLIKVM: 'blikvm',
  JETKVM: 'jetkvm',
  NANOKVM: 'nanokvm',
  V4L2_HID: 'v4l2_hid',
  CUSTOM: 'custom',
} as const;

export type KvmBackend = typeof KVM_BACKEND[keyof typeof KVM_BACKEND];

export const KVM_BACKENDS = [
  KVM_BACKEND.AUTO,
  KVM_BACKEND.KVMD,
  KVM_BACKEND.ONEKVM,
  KVM_BACKEND.PIKVM,
  KVM_BACKEND.BLIKVM,
  KVM_BACKEND.JETKVM,
  KVM_BACKEND.NANOKVM,
  KVM_BACKEND.V4L2_HID,
  KVM_BACKEND.CUSTOM,
] as const;

export const KVM_PROTOCOL_NAMESPACE = 'kvm' as const;

export const KVM_MSG = {
  START: 'kvm.start',
  STOP: 'kvm.stop',
  STATE: 'kvm.state',
  FRAME: 'kvm.frame',
  HID: 'kvm.hid',
  MSD: 'kvm.msd',
  ATX: 'kvm.atx',
} as const;

export type KvmMessageType = typeof KVM_MSG[keyof typeof KVM_MSG];

export const KVM_INBOUND_MESSAGE_TYPES: ReadonlySet<string> = new Set([
  KVM_MSG.START,
  KVM_MSG.STOP,
  KVM_MSG.HID,
  KVM_MSG.MSD,
  KVM_MSG.ATX,
]);

export const KVM_OUTBOUND_MESSAGE_TYPES: ReadonlySet<string> = new Set([
  KVM_MSG.STATE,
  KVM_MSG.FRAME,
  KVM_MSG.HID,
  KVM_MSG.MSD,
  KVM_MSG.ATX,
]);

export const KVM_LIMITS = {
  MAX_FRAME_BYTES: 4 * 1024 * 1024,
  MAX_FRAME_BASE64_CHARS: 5_592_408,
  MIN_FPS: 1,
  IDLE_MIN_FPS: 1,
  IDLE_MAX_FPS: 2,
  ACTIVE_DEFAULT_FPS: 15,
  H264_DEFAULT_FPS: 30,
  MAX_FPS: 240,
  KEYFRAME_HEARTBEAT_INTERVAL_MS: 5_000,
  ACTIVE_INPUT_HOLD_MS: 2_000,
  MAX_STREAM_QUEUE_FRAMES: 2,
  MAX_CONCURRENT_VIEWERS: 8,
  SERVER_BROWSER_BACKPRESSURE_HIGH_WATER_BYTES: 512 * 1024,
  SERVER_BROWSER_SEVERE_BACKPRESSURE_BYTES: 4 * 1024 * 1024,
  SERVER_DAEMON_BACKPRESSURE_HIGH_WATER_BYTES: 512 * 1024,
  HTTP_RPC_TIMEOUT_MS: 30_000,
  WS_RPC_TIMEOUT_MS: 60_000,
  MSD_REMOTE_PULL_TIMEOUT_MS: 1_800_000,
  MAX_PENDING_WS_REQUESTS: 256,
  MAX_PENDING_HTTP_REQUESTS: 64,
  HID_ABS_MIN: -32_768,
  HID_ABS_MAX: 32_767,
  HID_REL_MIN: -127,
  HID_REL_MAX: 127,
  HID_WHEEL_MIN: -127,
  HID_WHEEL_MAX: 127,
  HID_MAX_TYPE_TEXT_BYTES: 4_096,
  HID_MAX_KEY_NAME_CHARS: 64,
  HID_MAX_COMBO_KEYS: 8,
  MSD_MAX_URL_BYTES: 2_048,
  MSD_MAX_IMAGE_NAME_CHARS: 256,
  MAX_REQUEST_ID_CHARS: 128,
  MAX_VIEWER_SESSION_ID_CHARS: 128,
  MAX_ERROR_MESSAGE_CHARS: 512,
  MIN_STREAM_DIMENSION: 64,
  MAX_IMAGE_DIMENSION: 8_192,
  MIN_BITRATE_KBPS: 64,
  MAX_BITRATE_KBPS: 50_000,
} as const;

export const KVM_VIDEO_CODEC = {
  AUTO: 'auto',
  MJPEG: 'mjpeg',
  H264: 'h264',
} as const;

export type KvmVideoCodec = typeof KVM_VIDEO_CODEC[keyof typeof KVM_VIDEO_CODEC];

export const KVM_VIDEO_CODECS = [
  KVM_VIDEO_CODEC.AUTO,
  KVM_VIDEO_CODEC.MJPEG,
  KVM_VIDEO_CODEC.H264,
] as const;

export const KVM_FRAME_MIME_TYPE = {
  JPEG: 'image/jpeg',
  H264: 'video/h264',
} as const;

export type KvmFrameMimeType = typeof KVM_FRAME_MIME_TYPE[keyof typeof KVM_FRAME_MIME_TYPE];

export const KVM_FRAME_MIME_TYPES = [
  KVM_FRAME_MIME_TYPE.JPEG,
  KVM_FRAME_MIME_TYPE.H264,
] as const;

export const KVM_ENCODER_BACKEND = {
  MJPEG_PASSTHROUGH: 'mjpeg_passthrough',
  NATIVE_V4L2M2M: 'native_v4l2m2m',
  FFMPEG_V4L2M2M: 'ffmpeg_v4l2m2m',
  FFMPEG_VAAPI: 'ffmpeg_vaapi',
  FFMPEG_QSV: 'ffmpeg_qsv',
  FFMPEG_VIDEOTOOLBOX: 'ffmpeg_videotoolbox',
  FFMPEG_LIBX264: 'ffmpeg_libx264',
  FFMPEG_OPENH264: 'ffmpeg_openh264',
} as const;

export type KvmEncoderBackend = typeof KVM_ENCODER_BACKEND[keyof typeof KVM_ENCODER_BACKEND];

export const KVM_ENCODER_BACKENDS = [
  KVM_ENCODER_BACKEND.MJPEG_PASSTHROUGH,
  KVM_ENCODER_BACKEND.NATIVE_V4L2M2M,
  KVM_ENCODER_BACKEND.FFMPEG_V4L2M2M,
  KVM_ENCODER_BACKEND.FFMPEG_VAAPI,
  KVM_ENCODER_BACKEND.FFMPEG_QSV,
  KVM_ENCODER_BACKEND.FFMPEG_VIDEOTOOLBOX,
  KVM_ENCODER_BACKEND.FFMPEG_LIBX264,
  KVM_ENCODER_BACKEND.FFMPEG_OPENH264,
] as const;

export const KVM_PERFORMANCE_TIER = {
  CONSTRAINED: 'constrained',
  STANDARD: 'standard',
} as const;

export type KvmPerformanceTier = typeof KVM_PERFORMANCE_TIER[keyof typeof KVM_PERFORMANCE_TIER];

export const KVM_PERFORMANCE_TIERS = [
  KVM_PERFORMANCE_TIER.CONSTRAINED,
  KVM_PERFORMANCE_TIER.STANDARD,
] as const;

export const KVM_HID_EVENT = {
  MOUSE_MOVE_ABS: 'mouse_move_abs',
  MOUSE_MOVE: 'mouse_move',
  MOUSE_BUTTON: 'mouse_button',
  MOUSE_WHEEL: 'mouse_wheel',
  KEY: 'key',
  KEY_COMBO: 'key_combo',
  TYPE_TEXT: 'type_text',
  RELEASE_ALL: 'release_all',
} as const;

export type KvmHidEventType = typeof KVM_HID_EVENT[keyof typeof KVM_HID_EVENT];

export const KVM_MOUSE_BUTTON = {
  LEFT: 'left',
  RIGHT: 'right',
  MIDDLE: 'middle',
  BACK: 'back',
  FORWARD: 'forward',
  EXTRA: 'extra',
} as const;

export type KvmMouseButton = typeof KVM_MOUSE_BUTTON[keyof typeof KVM_MOUSE_BUTTON];

export const KVM_INPUT_STATE = {
  PRESSED: 'pressed',
  RELEASED: 'released',
  CLICK: 'click',
} as const;

export type KvmInputState = typeof KVM_INPUT_STATE[keyof typeof KVM_INPUT_STATE];

export const KVM_MSD_ACTION = {
  STATUS: 'status',
  LIST: 'list',
  UPLOAD_URL: 'upload_url',
  BIND: 'bind',
  MOUNT: 'mount',
  UNMOUNT: 'unmount',
  REMOVE: 'remove',
} as const;

export type KvmMsdAction = typeof KVM_MSD_ACTION[keyof typeof KVM_MSD_ACTION];

export const KVM_MSD_DRIVE_MODE = {
  CDROM: 'cdrom',
  FLASH: 'flash',
} as const;

export type KvmMsdDriveMode = typeof KVM_MSD_DRIVE_MODE[keyof typeof KVM_MSD_DRIVE_MODE];

export const KVM_MSD_ALLOWED_URL_SCHEMES = [
  'http',
  'https',
  'smb',
  'nfs',
  'sftp',
  'nbd',
] as const;

export type KvmMsdAllowedUrlScheme = typeof KVM_MSD_ALLOWED_URL_SCHEMES[number];

export const KVM_ATX_ACTION = {
  STATUS: 'status',
  POWER: 'power',
  POWER_LONG: 'power_long',
  RESET: 'reset',
} as const;

export type KvmAtxAction = typeof KVM_ATX_ACTION[keyof typeof KVM_ATX_ACTION];

export const KVM_STREAM_STATE = {
  IDLE: 'idle',
  STARTING: 'starting',
  STREAMING: 'streaming',
  STOPPING: 'stopping',
  STOPPED: 'stopped',
  UNAVAILABLE: 'unavailable',
  ERROR: 'error',
} as const;

export type KvmStreamState = typeof KVM_STREAM_STATE[keyof typeof KVM_STREAM_STATE];

export const KVM_ERROR = {
  INVALID_REQUEST: 'invalid_request',
  TARGET_FORBIDDEN: 'target_forbidden',
  EXEC_DISABLED: 'exec_disabled',
  RATE_LIMITED: 'rate_limited',
  AUTHORITY_REVOKED: 'authority_revoked',
  OFFLINE: 'offline',
  KVM_UNAVAILABLE: 'kvm_unavailable',
  KVM_NOT_CONFIGURED: 'kvm_not_configured',
  DRIVER_NOT_IMPLEMENTED: 'driver_not_implemented',
  AUTH_FAILED: 'auth_failed',
  SSRF_BLOCKED: 'ssrf_blocked',
  INVALID_URL: 'invalid_url',
  INVALID_URL_SCHEME: 'invalid_url_scheme',
  PATH_TRAVERSAL: 'path_traversal',
  MSD_UNAVAILABLE_NON_OTG: 'msd_unavailable_non_otg',
  MSD_BUSY: 'msd_busy',
  MSD_NOT_FOUND: 'msd_not_found',
  ATX_UNAVAILABLE: 'atx_unavailable',
  HID_UNAVAILABLE: 'hid_unavailable',
  STREAMER_UNAVAILABLE: 'streamer_unavailable',
  NO_SIGNAL: 'no_signal',
  CAPTURE_DEVICE_NOT_FOUND: 'capture_device_not_found',
  BACKEND_UNREACHABLE: 'backend_unreachable',
  WEBRTC_SESSION_REQUIRED: 'webrtc_session_required',
  FRAME_TOO_LARGE: 'frame_too_large',
  TIMEOUT: 'timeout',
  HTTP_ERROR: 'http_error',
  INTERNAL_ERROR: 'internal_error',
} as const;

export type KvmErrorCode = typeof KVM_ERROR[keyof typeof KVM_ERROR];

export const KVM_DIAG_STATUS = {
  OK: 'ok',
  WARNING: 'warning',
  ERROR: 'error',
  UNAVAILABLE: 'unavailable',
} as const;

export type KvmDiagStatus = typeof KVM_DIAG_STATUS[keyof typeof KVM_DIAG_STATUS];

export const KVM_DIAG_HINT = {
  NO_SIGNAL_EDID: 'no_signal_edid',
  WRONG_PORT_OR_NO_CAPTURE: 'wrong_port_or_no_capture',
  NON_OTG_MSD: 'non_otg_msd',
  CH9329_SERIAL_HID: 'ch9329_serial_hid',
  HID_DEVICE_MISSING: 'hid_device_missing',
  ATX_UNAVAILABLE: 'atx_unavailable',
  AUTH_FAILED: 'auth_failed',
  BACKEND_UNREACHABLE: 'backend_unreachable',
  WEBRTC_SESSION_REQUIRED: 'webrtc_session_required',
  CONSTRAINED_ENCODER: 'constrained_encoder',
} as const;

export type KvmDiagHint = typeof KVM_DIAG_HINT[keyof typeof KVM_DIAG_HINT];

export const KVM_DIAG_LIMITS = {
  MAX_MODE_CHARS: 64,
  MAX_DETAIL_CHARS: 256,
  MAX_HINTS: 16,
} as const;

export interface KvmSubsystemDiagnostic {
  status: KvmDiagStatus;
  mode?: string;
  code?: KvmErrorCode;
  detail?: string;
}

export interface KvmDiagnostics {
  video?: KvmSubsystemDiagnostic;
  hid?: KvmSubsystemDiagnostic;
  msd?: KvmSubsystemDiagnostic;
  atx?: KvmSubsystemDiagnostic;
  backend?: KvmSubsystemDiagnostic;
  hints?: KvmDiagHint[];
}

export function isKvmNamespaceType(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(`${KVM_PROTOCOL_NAMESPACE}.`);
}

export function hasKvmCapability(
  capabilities: readonly unknown[] | undefined,
  capability: KvmCapability = KVM_CAPABILITY.AIKVM,
): boolean {
  return Array.isArray(capabilities) && capabilities.includes(capability);
}

export function hasKvmMessageCapability(
  capabilities: readonly unknown[] | undefined,
  message: { type?: unknown; codec?: unknown },
): boolean {
  if (!hasKvmCapability(capabilities, KVM_CAPABILITY.AIKVM)) return false;
  switch (message.type) {
    case KVM_MSG.STOP:
      return true;
    case KVM_MSG.START: {
      if (message.codec === KVM_VIDEO_CODEC.H264) {
        return hasKvmCapability(capabilities, KVM_CAPABILITY.VIDEO_H264);
      }
      if (message.codec === KVM_VIDEO_CODEC.MJPEG) {
        return hasKvmCapability(capabilities, KVM_CAPABILITY.VIDEO_MJPEG);
      }
      return hasKvmCapability(capabilities, KVM_CAPABILITY.VIDEO_MJPEG)
        || hasKvmCapability(capabilities, KVM_CAPABILITY.VIDEO_H264);
    }
    case KVM_MSG.HID:
      return hasKvmCapability(capabilities, KVM_CAPABILITY.HID);
    case KVM_MSG.MSD:
      return hasKvmCapability(capabilities, KVM_CAPABILITY.MSD);
    case KVM_MSG.ATX:
      return hasKvmCapability(capabilities, KVM_CAPABILITY.ATX);
    default:
      return false;
  }
}

export function isLongRunningKvmMessage(message: { type?: unknown; action?: unknown }): boolean {
  return message.type === KVM_MSG.MSD
    && (message.action === KVM_MSD_ACTION.UPLOAD_URL || message.action === KVM_MSD_ACTION.BIND);
}

export const KVM_OCU_TOOL = {
  SCREENSHOT: 'screenshot',
  CLICK: 'click',
  MOVE: 'move',
  MOUSE_DOWN: 'mouse_down',
  MOUSE_UP: 'mouse_up',
  RIGHT_CLICK: 'right_click',
  DOUBLE_CLICK: 'double_click',
  TRIPLE_CLICK: 'triple_click',
  MIDDLE_CLICK: 'middle_click',
  DRAG: 'drag',
  SCROLL: 'scroll',
  TYPE: 'type',
  TYPE_TEXT: 'type_text',
  KEY: 'key',
  PRESS_KEY: 'press_key',
  HOLD_KEY: 'hold_key',
  KVM_MSD: 'kvm_msd',
  KVM_ATX: 'kvm_atx',
} as const;

export const KVM_OCU_TOOLS = [
  KVM_OCU_TOOL.SCREENSHOT,
  KVM_OCU_TOOL.CLICK,
  KVM_OCU_TOOL.MOVE,
  KVM_OCU_TOOL.MOUSE_DOWN,
  KVM_OCU_TOOL.MOUSE_UP,
  KVM_OCU_TOOL.RIGHT_CLICK,
  KVM_OCU_TOOL.DOUBLE_CLICK,
  KVM_OCU_TOOL.TRIPLE_CLICK,
  KVM_OCU_TOOL.MIDDLE_CLICK,
  KVM_OCU_TOOL.DRAG,
  KVM_OCU_TOOL.SCROLL,
  KVM_OCU_TOOL.TYPE,
  KVM_OCU_TOOL.TYPE_TEXT,
  KVM_OCU_TOOL.KEY,
  KVM_OCU_TOOL.PRESS_KEY,
  KVM_OCU_TOOL.HOLD_KEY,
  KVM_OCU_TOOL.KVM_MSD,
  KVM_OCU_TOOL.KVM_ATX,
] as const;

export type KvmOcuToolName = typeof KVM_OCU_TOOLS[number];

export interface KvmStartMessage {
  type: typeof KVM_MSG.START;
  viewerId: string;
  requestId?: string;
  fps?: number;
  idleFps?: number;
  codec?: KvmVideoCodec;
  maxWidth?: number;
  maxHeight?: number;
  maxBitrateKbps?: number;
}

export interface KvmStopMessage {
  type: typeof KVM_MSG.STOP;
  viewerId: string;
  requestId?: string;
}

export interface KvmStateMessage {
  type: typeof KVM_MSG.STATE;
  state: KvmStreamState;
  capabilities: KvmCapability[];
  backend?: KvmBackend;
  requestId?: string;
  viewerCount?: number;
  width?: number;
  height?: number;
  fps?: number;
  codec?: KvmVideoCodec;
  encoder?: KvmEncoderBackend;
  performanceTier?: KvmPerformanceTier;
  targetOs?: KvmTargetOs;
  diagnostics?: KvmDiagnostics;
  error?: KvmErrorCode;
  message?: string;
}

export interface KvmFrameMessage {
  type: typeof KVM_MSG.FRAME;
  mimeType: KvmFrameMimeType;
  data: string;
  seq: number;
  timestampMs: number;
  width?: number;
  height?: number;
  viewerId?: string;
  heartbeat?: boolean;
  keyframe?: boolean;
  codec?: KvmVideoCodec;
}

export type KvmHidPayload =
  | {
    event: typeof KVM_HID_EVENT.MOUSE_MOVE_ABS;
    x: number;
    y: number;
  }
  | {
    event: typeof KVM_HID_EVENT.MOUSE_MOVE;
    dx: number;
    dy: number;
  }
  | {
    event: typeof KVM_HID_EVENT.MOUSE_BUTTON;
    button: KvmMouseButton;
    state: KvmInputState;
  }
  | {
    event: typeof KVM_HID_EVENT.MOUSE_WHEEL;
    deltaX: number;
    deltaY: number;
  }
  | {
    event: typeof KVM_HID_EVENT.KEY;
    key: string;
    state: KvmInputState;
  }
  | {
    event: typeof KVM_HID_EVENT.KEY_COMBO;
    keys: string[];
  }
  | {
    event: typeof KVM_HID_EVENT.TYPE_TEXT;
    text: string;
    targetOs?: KvmTargetOs;
    allowClipboard?: boolean;
  }
  | {
    event: typeof KVM_HID_EVENT.RELEASE_ALL;
  };

export type KvmHidRequestMessage = KvmHidPayload & {
  type: typeof KVM_MSG.HID;
  requestId?: string;
};

export interface KvmHidResponseMessage {
  type: typeof KVM_MSG.HID;
  event?: KvmHidEventType;
  requestId?: string;
  ok: boolean;
  error?: KvmErrorCode;
  message?: string;
}

export type KvmHidMessage = KvmHidRequestMessage | KvmHidResponseMessage;

export interface KvmMsdRequestMessage {
  type: typeof KVM_MSG.MSD;
  action: KvmMsdAction;
  requestId?: string;
  image?: string;
  url?: string;
  mode?: KvmMsdDriveMode;
}

export interface KvmMsdResponseMessage {
  type: typeof KVM_MSG.MSD;
  action?: KvmMsdAction;
  requestId?: string;
  image?: string;
  mode?: KvmMsdDriveMode;
  ok: boolean;
  result?: unknown;
  error?: KvmErrorCode;
  message?: string;
}

export type KvmMsdMessage = KvmMsdRequestMessage | KvmMsdResponseMessage;

export interface KvmAtxRequestMessage {
  type: typeof KVM_MSG.ATX;
  action: KvmAtxAction;
  requestId?: string;
}

export interface KvmAtxResponseMessage {
  type: typeof KVM_MSG.ATX;
  action?: KvmAtxAction;
  requestId?: string;
  ok: boolean;
  result?: unknown;
  error?: KvmErrorCode;
  message?: string;
}

export type KvmAtxMessage = KvmAtxRequestMessage | KvmAtxResponseMessage;

export type KvmOutboundMessage =
  | KvmStateMessage
  | KvmFrameMessage
  | KvmHidResponseMessage
  | KvmMsdResponseMessage
  | KvmAtxResponseMessage;

export type KvmValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

const VALID_CAPABILITIES = new Set<string>(KVM_CAPABILITIES);
const VALID_BACKENDS = new Set<string>(KVM_BACKENDS);
const VALID_VIDEO_CODECS = new Set<string>(KVM_VIDEO_CODECS);
const VALID_FRAME_MIME_TYPES = new Set<string>(KVM_FRAME_MIME_TYPES);
const VALID_ENCODER_BACKENDS = new Set<string>(KVM_ENCODER_BACKENDS);
const VALID_PERFORMANCE_TIERS = new Set<string>(KVM_PERFORMANCE_TIERS);
const VALID_STREAM_STATES = new Set<string>(Object.values(KVM_STREAM_STATE));
const VALID_ERRORS = new Set<string>(Object.values(KVM_ERROR));
const VALID_DIAG_STATUSES = new Set<string>(Object.values(KVM_DIAG_STATUS));
const VALID_DIAG_HINTS = new Set<string>(Object.values(KVM_DIAG_HINT));
const VALID_MOUSE_BUTTONS = new Set<string>(Object.values(KVM_MOUSE_BUTTON));
const VALID_INPUT_STATES = new Set<string>(Object.values(KVM_INPUT_STATE));
const VALID_HID_EVENTS = new Set<string>(Object.values(KVM_HID_EVENT));
const VALID_MSD_ACTIONS = new Set<string>(Object.values(KVM_MSD_ACTION));
const VALID_MSD_DRIVE_MODES = new Set<string>(Object.values(KVM_MSD_DRIVE_MODE));
const VALID_MSD_SCHEMES = new Set<string>(KVM_MSD_ALLOWED_URL_SCHEMES);
const VALID_ATX_ACTIONS = new Set<string>(Object.values(KVM_ATX_ACTION));
const STRICT_BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const UTF8_ENCODER = new TextEncoder();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function utf8Bytes(value: string): number {
  return UTF8_ENCODER.encode(value).length;
}

export function decodedBase64Bytes(b64: string): number {
  let padding = 0;
  if (b64.endsWith('==')) padding = 2;
  else if (b64.endsWith('=')) padding = 1;
  return (b64.length * 3) / 4 - padding;
}

function isValidImageDimension(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isInteger(value)
    && value >= 1
    && value <= KVM_LIMITS.MAX_IMAGE_DIMENSION;
}

function isNonEmptyBoundedString(value: unknown, maxLen: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLen;
}

function isOptionalRequestId(value: unknown): value is string | undefined {
  return value === undefined || isNonEmptyBoundedString(value, KVM_LIMITS.MAX_REQUEST_ID_CHARS);
}

function validateSubsystemDiagnostic(raw: unknown): KvmValidationResult<KvmSubsystemDiagnostic> {
  if (!isRecord(raw)) return { ok: false, error: 'invalid_diagnostics' };
  if (typeof raw.status !== 'string' || !VALID_DIAG_STATUSES.has(raw.status)) {
    return { ok: false, error: 'invalid_diagnostics' };
  }
  if (raw.mode !== undefined && (typeof raw.mode !== 'string' || raw.mode.length > KVM_DIAG_LIMITS.MAX_MODE_CHARS)) {
    return { ok: false, error: 'invalid_diagnostics' };
  }
  if (raw.code !== undefined && (typeof raw.code !== 'string' || !VALID_ERRORS.has(raw.code))) {
    return { ok: false, error: 'invalid_diagnostics' };
  }
  if (raw.detail !== undefined && (typeof raw.detail !== 'string' || raw.detail.length > KVM_DIAG_LIMITS.MAX_DETAIL_CHARS)) {
    return { ok: false, error: 'invalid_diagnostics' };
  }
  return {
    ok: true,
    value: {
      status: raw.status as KvmDiagStatus,
      ...(raw.mode !== undefined ? { mode: raw.mode } : {}),
      ...(raw.code !== undefined ? { code: raw.code as KvmErrorCode } : {}),
      ...(raw.detail !== undefined ? { detail: raw.detail } : {}),
    },
  };
}

export function validateKvmDiagnostics(raw: unknown): KvmValidationResult<KvmDiagnostics> {
  if (!isRecord(raw)) return { ok: false, error: 'invalid_diagnostics' };
  const out: KvmDiagnostics = {};
  for (const key of ['video', 'hid', 'msd', 'atx', 'backend'] as const) {
    if (raw[key] !== undefined) {
      const checked = validateSubsystemDiagnostic(raw[key]);
      if (!checked.ok) return checked;
      out[key] = checked.value;
    }
  }
  if (raw.hints !== undefined) {
    if (
      !Array.isArray(raw.hints)
      || raw.hints.length > KVM_DIAG_LIMITS.MAX_HINTS
      || !raw.hints.every((h) => typeof h === 'string' && VALID_DIAG_HINTS.has(h))
    ) {
      return { ok: false, error: 'invalid_diagnostics' };
    }
    out.hints = [...new Set(raw.hints as KvmDiagHint[])];
  }
  return { ok: true, value: out };
}

export function isKvmCapability(value: unknown): value is KvmCapability {
  return typeof value === 'string' && VALID_CAPABILITIES.has(value);
}

export function isKvmBackend(value: unknown): value is KvmBackend {
  return typeof value === 'string' && VALID_BACKENDS.has(value);
}

export function isKvmVideoCodec(value: unknown): value is KvmVideoCodec {
  return typeof value === 'string' && VALID_VIDEO_CODECS.has(value);
}

export function isKvmFrameMimeType(value: unknown): value is KvmFrameMimeType {
  return typeof value === 'string' && VALID_FRAME_MIME_TYPES.has(value);
}

export function isKvmEncoderBackend(value: unknown): value is KvmEncoderBackend {
  return typeof value === 'string' && VALID_ENCODER_BACKENDS.has(value);
}

export function isKvmPerformanceTier(value: unknown): value is KvmPerformanceTier {
  return typeof value === 'string' && VALID_PERFORMANCE_TIERS.has(value);
}

/**
 * Normalizes a `[0, 1]` screen-space coordinate into USB HID signed
 * integer absolute coordinates (`[-32768, 32767]`), clamped safely.
 */
export function normalizeHidCoordinateToAbs(coord: number): number {
  if (!Number.isFinite(coord)) return 0;
  const clamped = Math.max(0, Math.min(1, coord));
  const scaled = Math.round((clamped - 0.5) * 65_536);
  const bounded = Math.max(KVM_LIMITS.HID_ABS_MIN, Math.min(KVM_LIMITS.HID_ABS_MAX, scaled));
  return bounded === 0 ? 0 : bounded;
}

export function isValidKvmMsdImageName(value: unknown): value is string {
  if (!isNonEmptyBoundedString(value, KVM_LIMITS.MSD_MAX_IMAGE_NAME_CHARS)) return false;
  if (value.includes('\0') || value.includes('/') || value.includes('\\')) return false;
  if (value === '.' || value === '..' || value.includes('..')) return false;
  return !/[\r\n]/.test(value);
}

export function isValidKvmMsdImageUrl(value: unknown): value is string {
  if (!isNonEmptyBoundedString(value, KVM_LIMITS.MSD_MAX_URL_BYTES)) return false;
  if (utf8Bytes(value) > KVM_LIMITS.MSD_MAX_URL_BYTES) return false;
  if (/[\x00-\x1f\x7f\s]/.test(value)) return false;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  const scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
  if (!VALID_MSD_SCHEMES.has(scheme)) return false;
  return Boolean(parsed.hostname);
}

export function validateKvmHidPayload(raw: unknown): KvmValidationResult<KvmHidPayload> {
  if (!isRecord(raw)) return { ok: false, error: 'not_object' };
  const event = raw.event;
  switch (event) {
    case KVM_HID_EVENT.MOUSE_MOVE_ABS: {
      if (
        typeof raw.x !== 'number' || !Number.isFinite(raw.x)
        || typeof raw.y !== 'number' || !Number.isFinite(raw.y)
      ) {
        return { ok: false, error: 'invalid_coordinates' };
      }
      if (raw.x < 0 || raw.x > 1 || raw.y < 0 || raw.y > 1) {
        return { ok: false, error: 'coordinates_out_of_range' };
      }
      return { ok: true, value: { event, x: raw.x, y: raw.y } };
    }
    case KVM_HID_EVENT.MOUSE_MOVE: {
      if (
        typeof raw.dx !== 'number' || !Number.isInteger(raw.dx)
        || typeof raw.dy !== 'number' || !Number.isInteger(raw.dy)
      ) {
        return { ok: false, error: 'invalid_delta' };
      }
      if (
        raw.dx < KVM_LIMITS.HID_REL_MIN || raw.dx > KVM_LIMITS.HID_REL_MAX
        || raw.dy < KVM_LIMITS.HID_REL_MIN || raw.dy > KVM_LIMITS.HID_REL_MAX
      ) {
        return { ok: false, error: 'delta_out_of_range' };
      }
      return { ok: true, value: { event, dx: raw.dx, dy: raw.dy } };
    }
    case KVM_HID_EVENT.MOUSE_BUTTON: {
      if (typeof raw.button !== 'string' || !VALID_MOUSE_BUTTONS.has(raw.button)) {
        return { ok: false, error: 'invalid_button' };
      }
      if (typeof raw.state !== 'string' || !VALID_INPUT_STATES.has(raw.state)) {
        return { ok: false, error: 'invalid_state' };
      }
      return {
        ok: true,
        value: {
          event,
          button: raw.button as KvmMouseButton,
          state: raw.state as KvmInputState,
        },
      };
    }
    case KVM_HID_EVENT.MOUSE_WHEEL: {
      if (
        typeof raw.deltaX !== 'number' || !Number.isInteger(raw.deltaX)
        || typeof raw.deltaY !== 'number' || !Number.isInteger(raw.deltaY)
      ) {
        return { ok: false, error: 'invalid_wheel_delta' };
      }
      if (
        raw.deltaX < KVM_LIMITS.HID_WHEEL_MIN || raw.deltaX > KVM_LIMITS.HID_WHEEL_MAX
        || raw.deltaY < KVM_LIMITS.HID_WHEEL_MIN || raw.deltaY > KVM_LIMITS.HID_WHEEL_MAX
      ) {
        return { ok: false, error: 'wheel_delta_out_of_range' };
      }
      return { ok: true, value: { event, deltaX: raw.deltaX, deltaY: raw.deltaY } };
    }
    case KVM_HID_EVENT.KEY: {
      if (!isNonEmptyBoundedString(raw.key, KVM_LIMITS.HID_MAX_KEY_NAME_CHARS)) {
        return { ok: false, error: 'invalid_key' };
      }
      if (typeof raw.state !== 'string' || !VALID_INPUT_STATES.has(raw.state)) {
        return { ok: false, error: 'invalid_state' };
      }
      return {
        ok: true,
        value: {
          event,
          key: raw.key.trim(),
          state: raw.state as KvmInputState,
        },
      };
    }
    case KVM_HID_EVENT.KEY_COMBO: {
      if (
        !Array.isArray(raw.keys)
        || raw.keys.length === 0
        || raw.keys.length > KVM_LIMITS.HID_MAX_COMBO_KEYS
        || !raw.keys.every((k) => isNonEmptyBoundedString(k, KVM_LIMITS.HID_MAX_KEY_NAME_CHARS))
      ) {
        return { ok: false, error: 'invalid_key_combo' };
      }
      return { ok: true, value: { event, keys: raw.keys.map((k) => k.trim()) } };
    }
    case KVM_HID_EVENT.TYPE_TEXT: {
      if (
        typeof raw.text !== 'string'
        || raw.text.length === 0
        || utf8Bytes(raw.text) > KVM_LIMITS.HID_MAX_TYPE_TEXT_BYTES
      ) {
        return { ok: false, error: 'invalid_text' };
      }
      if (raw.targetOs !== undefined && !isKvmTargetOs(raw.targetOs)) {
        return { ok: false, error: 'invalid_targetOs' };
      }
      if (raw.allowClipboard !== undefined && typeof raw.allowClipboard !== 'boolean') {
        return { ok: false, error: 'invalid_allowClipboard' };
      }
      const value: Extract<KvmHidPayload, { event: typeof KVM_HID_EVENT.TYPE_TEXT }> = {
        event,
        text: raw.text,
        ...(raw.targetOs !== undefined ? { targetOs: raw.targetOs } : {}),
        ...(raw.allowClipboard !== undefined ? { allowClipboard: raw.allowClipboard } : {}),
      };
      return { ok: true, value };
    }
    case KVM_HID_EVENT.RELEASE_ALL: {
      return { ok: true, value: { event } };
    }
    default:
      return { ok: false, error: 'invalid_hid_event' };
  }
}

export function validateKvmMsdPayload(raw: unknown): KvmValidationResult<KvmMsdRequestMessage> {
  if (!isRecord(raw)) return { ok: false, error: 'not_object' };
  if (raw.type !== KVM_MSG.MSD) return { ok: false, error: 'invalid_type' };
  if (!isOptionalRequestId(raw.requestId)) return { ok: false, error: 'invalid_requestId' };
  if (typeof raw.action !== 'string' || !VALID_MSD_ACTIONS.has(raw.action)) {
    return { ok: false, error: 'invalid_msd_action' };
  }
  const action = raw.action as KvmMsdAction;

  if (raw.mode !== undefined) {
    if (typeof raw.mode !== 'string' || !VALID_MSD_DRIVE_MODES.has(raw.mode)) {
      return { ok: false, error: 'invalid_msd_mode' };
    }
  }
  const mode = raw.mode as KvmMsdDriveMode | undefined;

  if (action === KVM_MSD_ACTION.UPLOAD_URL || action === KVM_MSD_ACTION.BIND) {
    if (!isValidKvmMsdImageUrl(raw.url)) {
      return { ok: false, error: 'invalid_msd_url' };
    }
    if (raw.image !== undefined && !isValidKvmMsdImageName(raw.image)) {
      return { ok: false, error: 'invalid_msd_image' };
    }
  } else if (action === KVM_MSD_ACTION.MOUNT || action === KVM_MSD_ACTION.REMOVE) {
    if (raw.image !== undefined && !isValidKvmMsdImageName(raw.image)) {
      return { ok: false, error: 'invalid_msd_image' };
    }
    if (action === KVM_MSD_ACTION.REMOVE && !isValidKvmMsdImageName(raw.image)) {
      return { ok: false, error: 'invalid_msd_image' };
    }
  }

  return {
    ok: true,
    value: {
      type: KVM_MSG.MSD,
      action,
      ...(raw.requestId !== undefined ? { requestId: raw.requestId } : {}),
      ...(raw.image !== undefined ? { image: raw.image as string } : {}),
      ...(raw.url !== undefined ? { url: raw.url as string } : {}),
      ...(mode !== undefined ? { mode } : {}),
    },
  };
}

export function validateKvmAtxPayload(raw: unknown): KvmValidationResult<KvmAtxRequestMessage> {
  if (!isRecord(raw)) return { ok: false, error: 'not_object' };
  if (raw.type !== KVM_MSG.ATX) return { ok: false, error: 'invalid_type' };
  if (!isOptionalRequestId(raw.requestId)) return { ok: false, error: 'invalid_requestId' };
  if (typeof raw.action !== 'string' || !VALID_ATX_ACTIONS.has(raw.action)) {
    return { ok: false, error: 'invalid_atx_action' };
  }
  return {
    ok: true,
    value: {
      type: KVM_MSG.ATX,
      action: raw.action as KvmAtxAction,
      ...(raw.requestId !== undefined ? { requestId: raw.requestId } : {}),
    },
  };
}

export function validateKvmInboundMessage(
  raw: unknown,
): KvmValidationResult<
  KvmStartMessage | KvmStopMessage | KvmHidRequestMessage | KvmMsdRequestMessage | KvmAtxRequestMessage
> {
  if (!isRecord(raw)) return { ok: false, error: 'not_object' };
  if (typeof raw.type !== 'string' || !KVM_INBOUND_MESSAGE_TYPES.has(raw.type)) {
    return { ok: false, error: 'invalid_type' };
  }
  if (!isOptionalRequestId(raw.requestId)) return { ok: false, error: 'invalid_requestId' };

  switch (raw.type) {
    case KVM_MSG.START: {
      if (!isNonEmptyBoundedString(raw.viewerId, KVM_LIMITS.MAX_VIEWER_SESSION_ID_CHARS)) {
        return { ok: false, error: 'invalid_viewerId' };
      }
      if (raw.fps !== undefined) {
        if (
          typeof raw.fps !== 'number'
          || !Number.isInteger(raw.fps)
          || raw.fps < KVM_LIMITS.MIN_FPS
          || raw.fps > KVM_LIMITS.MAX_FPS
        ) {
          return { ok: false, error: 'invalid_fps' };
        }
      }
      if (raw.idleFps !== undefined) {
        if (
          typeof raw.idleFps !== 'number'
          || !Number.isInteger(raw.idleFps)
          || raw.idleFps < KVM_LIMITS.IDLE_MIN_FPS
          || raw.idleFps > KVM_LIMITS.IDLE_MAX_FPS
        ) {
          return { ok: false, error: 'invalid_idleFps' };
        }
      }
      if (raw.codec !== undefined && !isKvmVideoCodec(raw.codec)) {
        return { ok: false, error: 'invalid_codec' };
      }
      if (
        raw.maxWidth !== undefined
        && (!isValidImageDimension(raw.maxWidth) || raw.maxWidth < KVM_LIMITS.MIN_STREAM_DIMENSION)
      ) {
        return { ok: false, error: 'invalid_maxWidth' };
      }
      if (
        raw.maxHeight !== undefined
        && (!isValidImageDimension(raw.maxHeight) || raw.maxHeight < KVM_LIMITS.MIN_STREAM_DIMENSION)
      ) {
        return { ok: false, error: 'invalid_maxHeight' };
      }
      if (
        raw.maxBitrateKbps !== undefined
        && (typeof raw.maxBitrateKbps !== 'number'
          || !Number.isInteger(raw.maxBitrateKbps)
          || raw.maxBitrateKbps < KVM_LIMITS.MIN_BITRATE_KBPS
          || raw.maxBitrateKbps > KVM_LIMITS.MAX_BITRATE_KBPS)
      ) {
        return { ok: false, error: 'invalid_maxBitrateKbps' };
      }
      return {
        ok: true,
        value: {
          type: KVM_MSG.START,
          viewerId: raw.viewerId,
          ...(raw.requestId !== undefined ? { requestId: raw.requestId } : {}),
          ...(raw.fps !== undefined ? { fps: raw.fps } : {}),
          ...(raw.idleFps !== undefined ? { idleFps: raw.idleFps } : {}),
          ...(raw.codec !== undefined ? { codec: raw.codec } : {}),
          ...(raw.maxWidth !== undefined ? { maxWidth: raw.maxWidth } : {}),
          ...(raw.maxHeight !== undefined ? { maxHeight: raw.maxHeight } : {}),
          ...(raw.maxBitrateKbps !== undefined ? { maxBitrateKbps: raw.maxBitrateKbps } : {}),
        },
      };
    }
    case KVM_MSG.STOP: {
      if (!isNonEmptyBoundedString(raw.viewerId, KVM_LIMITS.MAX_VIEWER_SESSION_ID_CHARS)) {
        return { ok: false, error: 'invalid_viewerId' };
      }
      return {
        ok: true,
        value: {
          type: KVM_MSG.STOP,
          viewerId: raw.viewerId,
          ...(raw.requestId !== undefined ? { requestId: raw.requestId } : {}),
        },
      };
    }
    case KVM_MSG.HID: {
      const hid = validateKvmHidPayload(raw);
      if (!hid.ok) return hid;
      return {
        ok: true,
        value: {
          type: KVM_MSG.HID,
          ...hid.value,
          ...(raw.requestId !== undefined ? { requestId: raw.requestId } : {}),
        },
      };
    }
    case KVM_MSG.MSD:
      return validateKvmMsdPayload(raw);
    case KVM_MSG.ATX:
      return validateKvmAtxPayload(raw);
    default:
      return { ok: false, error: 'invalid_type' };
  }
}

function validateResponseCommon(
  raw: Record<string, unknown>,
): KvmValidationResult<{ ok: boolean; error?: KvmErrorCode; message?: string }> {
  if (typeof raw.ok !== 'boolean') return { ok: false, error: 'invalid_ok' };
  if (raw.error !== undefined && (typeof raw.error !== 'string' || !VALID_ERRORS.has(raw.error))) {
    return { ok: false, error: 'invalid_error' };
  }
  if (raw.ok && raw.error !== undefined) {
    return { ok: false, error: 'success_forbids_error' };
  }
  if (!raw.ok && raw.error === undefined) {
    return { ok: false, error: 'failure_requires_error' };
  }
  if (
    raw.message !== undefined
    && (typeof raw.message !== 'string' || raw.message.length > KVM_LIMITS.MAX_ERROR_MESSAGE_CHARS)
  ) {
    return { ok: false, error: 'invalid_message' };
  }
  return {
    ok: true,
    value: {
      ok: raw.ok,
      ...(raw.error !== undefined ? { error: raw.error as KvmErrorCode } : {}),
      ...(raw.message !== undefined ? { message: raw.message as string } : {}),
    },
  };
}

export function validateKvmOutboundMessage(
  raw: unknown,
): KvmValidationResult<KvmOutboundMessage> {
  if (!isRecord(raw)) return { ok: false, error: 'not_object' };
  if (typeof raw.type !== 'string' || !KVM_OUTBOUND_MESSAGE_TYPES.has(raw.type)) {
    return { ok: false, error: 'invalid_type' };
  }
  if (!isOptionalRequestId(raw.requestId)) return { ok: false, error: 'invalid_requestId' };

  switch (raw.type) {
    case KVM_MSG.STATE: {
      if (typeof raw.state !== 'string' || !VALID_STREAM_STATES.has(raw.state)) {
        return { ok: false, error: 'invalid_state' };
      }
      if (!Array.isArray(raw.capabilities) || !raw.capabilities.every(isKvmCapability)) {
        return { ok: false, error: 'invalid_capabilities' };
      }
      if (raw.backend !== undefined && !isKvmBackend(raw.backend)) {
        return { ok: false, error: 'invalid_backend' };
      }
      if (
        raw.viewerCount !== undefined
        && (typeof raw.viewerCount !== 'number' || !Number.isSafeInteger(raw.viewerCount) || raw.viewerCount < 0)
      ) {
        return { ok: false, error: 'invalid_viewerCount' };
      }
      if (raw.width !== undefined && !isValidImageDimension(raw.width)) {
        return { ok: false, error: 'invalid_dimensions' };
      }
      if (raw.height !== undefined && !isValidImageDimension(raw.height)) {
        return { ok: false, error: 'invalid_dimensions' };
      }
      if (raw.fps !== undefined
        && (typeof raw.fps !== 'number'
          || !Number.isInteger(raw.fps)
          || raw.fps < KVM_LIMITS.MIN_FPS
          || raw.fps > KVM_LIMITS.MAX_FPS)
      ) {
        return { ok: false, error: 'invalid_fps' };
      }
      if (raw.codec !== undefined && !isKvmVideoCodec(raw.codec)) {
        return { ok: false, error: 'invalid_codec' };
      }
      if (raw.encoder !== undefined && !isKvmEncoderBackend(raw.encoder)) {
        return { ok: false, error: 'invalid_encoder' };
      }
      if (raw.performanceTier !== undefined && !isKvmPerformanceTier(raw.performanceTier)) {
        return { ok: false, error: 'invalid_performanceTier' };
      }
      if (raw.targetOs !== undefined && !isKvmTargetOs(raw.targetOs)) {
        return { ok: false, error: 'invalid_targetOs' };
      }
      let diagnostics: KvmDiagnostics | undefined;
      if (raw.diagnostics !== undefined) {
        const diagCheck = validateKvmDiagnostics(raw.diagnostics);
        if (!diagCheck.ok) return diagCheck;
        diagnostics = diagCheck.value;
      }
      if (raw.error !== undefined && (typeof raw.error !== 'string' || !VALID_ERRORS.has(raw.error))) {
        return { ok: false, error: 'invalid_error' };
      }
      if (
        raw.message !== undefined
        && (typeof raw.message !== 'string' || raw.message.length > KVM_LIMITS.MAX_ERROR_MESSAGE_CHARS)
      ) {
        return { ok: false, error: 'invalid_message' };
      }
      return {
        ok: true,
        value: {
          type: KVM_MSG.STATE,
          state: raw.state as KvmStreamState,
          capabilities: [...new Set(raw.capabilities)],
          ...(raw.backend !== undefined ? { backend: raw.backend } : {}),
          ...(raw.requestId !== undefined ? { requestId: raw.requestId } : {}),
          ...(raw.viewerCount !== undefined ? { viewerCount: raw.viewerCount as number } : {}),
          ...(raw.width !== undefined ? { width: raw.width as number } : {}),
          ...(raw.height !== undefined ? { height: raw.height as number } : {}),
          ...(raw.fps !== undefined ? { fps: raw.fps as number } : {}),
          ...(raw.codec !== undefined ? { codec: raw.codec } : {}),
          ...(raw.encoder !== undefined ? { encoder: raw.encoder } : {}),
          ...(raw.performanceTier !== undefined ? { performanceTier: raw.performanceTier } : {}),
          ...(raw.targetOs !== undefined ? { targetOs: raw.targetOs } : {}),
          ...(diagnostics !== undefined ? { diagnostics } : {}),
          ...(raw.error !== undefined ? { error: raw.error as KvmErrorCode } : {}),
          ...(raw.message !== undefined ? { message: raw.message } : {}),
        },
      };
    }
    case KVM_MSG.FRAME: {
      if (!isKvmFrameMimeType(raw.mimeType)) return { ok: false, error: 'invalid_mimeType' };
      if (
        typeof raw.data !== 'string'
        || raw.data.length === 0
        || raw.data.length > KVM_LIMITS.MAX_FRAME_BASE64_CHARS
        || raw.data.length % 4 !== 0
        || !STRICT_BASE64_PATTERN.test(raw.data)
        || decodedBase64Bytes(raw.data) > KVM_LIMITS.MAX_FRAME_BYTES
      ) {
        return { ok: false, error: 'invalid_frame_data' };
      }
      if (typeof raw.seq !== 'number' || !Number.isSafeInteger(raw.seq) || raw.seq < 0) {
        return { ok: false, error: 'invalid_seq' };
      }
      if (typeof raw.timestampMs !== 'number' || !Number.isSafeInteger(raw.timestampMs) || raw.timestampMs < 0) {
        return { ok: false, error: 'invalid_timestampMs' };
      }
      if (raw.width !== undefined && !isValidImageDimension(raw.width)) {
        return { ok: false, error: 'invalid_dimensions' };
      }
      if (raw.height !== undefined && !isValidImageDimension(raw.height)) {
        return { ok: false, error: 'invalid_dimensions' };
      }
      if (
        raw.viewerId !== undefined
        && !isNonEmptyBoundedString(raw.viewerId, KVM_LIMITS.MAX_VIEWER_SESSION_ID_CHARS)
      ) {
        return { ok: false, error: 'invalid_viewerId' };
      }
      if (raw.heartbeat !== undefined && typeof raw.heartbeat !== 'boolean') {
        return { ok: false, error: 'invalid_heartbeat' };
      }
      if (raw.keyframe !== undefined && typeof raw.keyframe !== 'boolean') {
        return { ok: false, error: 'invalid_keyframe' };
      }
      if (raw.codec !== undefined) {
        if (!isKvmVideoCodec(raw.codec)) {
          return { ok: false, error: 'invalid_codec' };
        }
        if (
          (raw.codec === KVM_VIDEO_CODEC.MJPEG && raw.mimeType !== KVM_FRAME_MIME_TYPE.JPEG)
          || (raw.codec === KVM_VIDEO_CODEC.H264 && raw.mimeType !== KVM_FRAME_MIME_TYPE.H264)
        ) {
          return { ok: false, error: 'invalid_codec' };
        }
      }
      return {
        ok: true,
        value: {
          type: KVM_MSG.FRAME,
          mimeType: raw.mimeType,
          data: raw.data,
          seq: raw.seq,
          timestampMs: raw.timestampMs,
          ...(raw.width !== undefined ? { width: raw.width as number } : {}),
          ...(raw.height !== undefined ? { height: raw.height as number } : {}),
          ...(raw.viewerId !== undefined ? { viewerId: raw.viewerId as string } : {}),
          ...(raw.heartbeat !== undefined ? { heartbeat: raw.heartbeat as boolean } : {}),
          ...(raw.keyframe !== undefined ? { keyframe: raw.keyframe as boolean } : {}),
          ...(raw.codec !== undefined ? { codec: raw.codec } : {}),
        },
      };
    }
    case KVM_MSG.HID: {
      const common = validateResponseCommon(raw);
      if (!common.ok) return common;
      if (raw.event !== undefined) {
        if (typeof raw.event !== 'string' || !VALID_HID_EVENTS.has(raw.event)) {
          return { ok: false, error: 'invalid_hid_event' };
        }
      } else if (common.value.ok) {
        return { ok: false, error: 'invalid_hid_event' };
      }
      return {
        ok: true,
        value: {
          type: KVM_MSG.HID,
          ...(raw.event !== undefined ? { event: raw.event as KvmHidEventType } : {}),
          ...common.value,
          ...(raw.requestId !== undefined ? { requestId: raw.requestId } : {}),
        },
      };
    }
    case KVM_MSG.MSD: {
      const common = validateResponseCommon(raw);
      if (!common.ok) return common;
      if (raw.action !== undefined) {
        if (typeof raw.action !== 'string' || !VALID_MSD_ACTIONS.has(raw.action)) {
          return { ok: false, error: 'invalid_msd_action' };
        }
      } else if (common.value.ok) {
        return { ok: false, error: 'invalid_msd_action' };
      }
      if (raw.image !== undefined && !isValidKvmMsdImageName(raw.image)) {
        return { ok: false, error: 'invalid_msd_image' };
      }
      if (
        raw.mode !== undefined
        && (typeof raw.mode !== 'string' || !VALID_MSD_DRIVE_MODES.has(raw.mode))
      ) {
        return { ok: false, error: 'invalid_msd_mode' };
      }
      return {
        ok: true,
        value: {
          type: KVM_MSG.MSD,
          ...(raw.action !== undefined ? { action: raw.action as KvmMsdAction } : {}),
          ...common.value,
          ...(raw.requestId !== undefined ? { requestId: raw.requestId } : {}),
          ...(raw.image !== undefined ? { image: raw.image as string } : {}),
          ...(raw.mode !== undefined ? { mode: raw.mode as KvmMsdDriveMode } : {}),
          ...(raw.result !== undefined ? { result: raw.result } : {}),
        },
      };
    }
    case KVM_MSG.ATX: {
      const common = validateResponseCommon(raw);
      if (!common.ok) return common;
      if (raw.action !== undefined) {
        if (typeof raw.action !== 'string' || !VALID_ATX_ACTIONS.has(raw.action)) {
          return { ok: false, error: 'invalid_atx_action' };
        }
      } else if (common.value.ok) {
        return { ok: false, error: 'invalid_atx_action' };
      }
      return {
        ok: true,
        value: {
          type: KVM_MSG.ATX,
          ...(raw.action !== undefined ? { action: raw.action as KvmAtxAction } : {}),
          ...common.value,
          ...(raw.requestId !== undefined ? { requestId: raw.requestId } : {}),
          ...(raw.result !== undefined ? { result: raw.result } : {}),
        },
      };
    }
    default:
      return { ok: false, error: 'invalid_type' };
  }
}
