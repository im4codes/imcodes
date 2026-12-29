/**
 * Canonical shared contract for PC App screen capture, annotation, screen recording,
 * local OCR, on-device/loopback translation, and AI session delivery.
 */

export const PC_APP_SCREEN_CAPTURE_CHANNELS = Object.freeze({
  getState: 'imcodes:pc-screen-capture:get-state',
  updateConfig: 'imcodes:pc-screen-capture:update-config',
  startScreenshot: 'imcodes:pc-screen-capture:start-screenshot',
  startRecording: 'imcodes:pc-screen-capture:start-recording',
  stopRecording: 'imcodes:pc-screen-capture:stop-recording',
  checkPermission: 'imcodes:pc-screen-capture:check-permission',
  openPermissionSettings: 'imcodes:pc-screen-capture:open-permission-settings',
  syncTargetSessions: 'imcodes:pc-screen-capture:sync-target-sessions',
  getCapabilities: 'imcodes:pc-screen-capture:get-capabilities',
  deliverCapture: 'imcodes:pc-screen-capture:deliver-capture',
  readDeliveryFile: 'imcodes:pc-screen-capture:read-delivery-file',
  deliveryProgress: 'imcodes:pc-screen-capture:delivery-progress',
  ackDelivery: 'imcodes:pc-screen-capture:ack-delivery',
  changed: 'imcodes:pc-screen-capture:changed',
} as const);

export const DEFAULT_SCREENSHOT_SHORTCUT = 'CommandOrControl+Alt+A' as const;
export const DEFAULT_RECORD_SHORTCUT = 'CommandOrControl+Alt+R' as const;
export const DEFAULT_TRANSLATE_TARGET_LANG = 'zh-Hans' as const;

export const DEFAULT_OLLAMA_LOOPBACK_ENDPOINT = 'http://127.0.0.1:11434' as const;
export const DEFAULT_LM_STUDIO_LOOPBACK_ENDPOINT = 'http://127.0.0.1:1234' as const;

export const PC_SCREEN_CAPTURE_LIMITS = Object.freeze({
  maxImageBytes: 32 * 1024 * 1024, // 32 MiB PNG
  maxVideoBytes: 256 * 1024 * 1024, // 256 MiB AI delivery limit (capped below FILE_TRANSFER_LIMITS.MAX_FILE_SIZE)
  maxLocalRecordBytes: 2 * 1024 * 1024 * 1024, // 2 GiB local disk recording safety cap
  maxTextBytes: 512 * 1024, // 512 KiB OCR/translated text
  maxShortcutLen: 64,
  maxCaptionLen: 2000,
  maxSessions: 500,
  maxTargetLangLen: 32,
  maxModelNameLen: 128,
  maxEndpointLen: 256,
  maxLlmResponseBytes: 256 * 1024,
  maxDeliveryChunkBytes: 8 * 1024 * 1024, // 8 MiB IPC chunk when streaming recorded video
  llmProbeTimeoutMs: 1_500,
  llmTranslateTimeoutMs: 30_000,
  deliveryAckTimeoutMs: 15_000,
  deliveryProgressTimeoutMs: 30_000,
  deliveryMaxUploadMs: 5 * 60_000,
} as const);

export type PcCaptureDeliveryKind = 'image' | 'video' | 'text';
export type PcCaptureDeliveryMode = 'attach' | 'send_now';
export type PcCapturePermissionStatus = 'granted' | 'denied' | 'restricted' | 'not-determined' | 'unknown';
export type PcCaptureTranslateEngine = 'apple_translation' | 'apple_foundation_models' | 'local_llm';
export type PcCaptureOcrEngine = 'apple_vision' | 'windows_winrt' | 'none';

export interface PcScreenCaptureConfig {
  enabled: boolean;
  screenshotShortcut: string;
  recordShortcut: string;
  translateTargetLang: string;
  localLlmEndpoint: string;
  localLlmModel: string;
}

export interface PcCaptureTargetSession {
  serverId: string;
  serverName: string;
  sessionName: string;
  label: string;
  isSub: boolean;
  isActive: boolean;
  state: string;
  parentSessionName?: string | null;
  relayOrigin?: string | null;
  accountUserId?: string | null;
}

export interface PcCaptureOcrHit {
  text: string;
  confidence: number;
  bbox: [number, number, number, number];
}

export interface PcCaptureOcrResult {
  ok: boolean;
  text: string;
  hits: PcCaptureOcrHit[];
  engine: PcCaptureOcrEngine;
  width?: number;
  height?: number;
  error?: string;
}

export interface PcCaptureTranslateCapabilities {
  ocrAvailable: boolean;
  ocrEngine: PcCaptureOcrEngine;
  translateAvailable: boolean;
  translateEngine: PcCaptureTranslateEngine | null;
  availableEngines: PcCaptureTranslateEngine[];
  supportedLanguages?: string[];
  localLlmEndpoint?: string | null;
  localLlmModel?: string | null;
  localLlmModels?: string[];
  error?: string | null;
}

export interface PcCaptureTranslateResult {
  ok: boolean;
  translatedText?: string;
  sourceLang?: string | null;
  targetLang: string;
  engine?: PcCaptureTranslateEngine | null;
  error?: string;
}

export interface PcCaptureDeliveryRequest {
  requestId: string;
  kind: PcCaptureDeliveryKind;
  mode: PcCaptureDeliveryMode;
  target: PcCaptureTargetSession;
  fileName: string;
  mimeType: string;
  bytesBase64?: string;
  filePath?: string;
  text?: string;
  caption?: string;
  focusMainWindow?: boolean;
}

export interface PcCaptureDeliveryAck {
  requestId: string;
  ok: boolean;
  error?: string;
  message?: string;
}

export interface PcCaptureDeliveryProgress {
  requestId: string;
  phase?: 'reading' | 'uploading' | 'sending';
  loaded?: number;
  total?: number;
}

export interface PcCaptureReadDeliveryFileRequest {
  requestId: string;
  offset?: number;
  length?: number;
}

export type PcCaptureReadDeliveryFileResult =
  | {
      ok: true;
      data: Uint8Array;
      offset: number;
      totalBytes: number;
      eof: boolean;
    }
  | {
      ok: false;
      error: string;
    };

export interface PcScreenCaptureState {
  config: PcScreenCaptureConfig;
  platform: string;
  permissionStatus: PcCapturePermissionStatus;
  screenshotShortcutRegistered: boolean;
  recordShortcutRegistered: boolean;
  shortcutErrors: {
    screenshot?: string | null;
    record?: string | null;
  };
  capabilities: PcCaptureTranslateCapabilities;
  sessionCount: number;
  recordingActive: boolean;
  overlayOpen: boolean;
  lastError: string | null;
}

export type PcScreenCaptureCommandResult =
  | { ok: true; state?: PcScreenCaptureState }
  | { ok: false; error: string; state?: PcScreenCaptureState };

export function createDefaultPcScreenCaptureConfig(): PcScreenCaptureConfig {
  return {
    enabled: true,
    screenshotShortcut: DEFAULT_SCREENSHOT_SHORTCUT,
    recordShortcut: DEFAULT_RECORD_SHORTCUT,
    translateTargetLang: DEFAULT_TRANSLATE_TARGET_LANG,
    localLlmEndpoint: '',
    localLlmModel: '',
  };
}

/**
 * Strictly validate that a local LLM endpoint points to a loopback address only.
 * Rejects non-HTTP(S) schemes, credentials, external/LAN hosts, and malformed URLs.
 */
export function validateLoopbackHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > PC_SCREEN_CAPTURE_LIMITS.maxEndpointLen) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.search || parsed.hash) return null;
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
  if (!isLoopback) return null;
  const basePath = parsed.pathname.replace(/\/+$/u, '');
  if (basePath && basePath !== '/') {
    return `${parsed.origin}${basePath}`;
  }
  return parsed.origin;
}

export function validateShortcutAccelerator(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  if (trimmed.length > PC_SCREEN_CAPTURE_LIMITS.maxShortcutLen) return null;
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) return null;
  return trimmed;
}

export function normalizePcScreenCaptureConfig(
  raw: unknown,
  fallback: PcScreenCaptureConfig = createDefaultPcScreenCaptureConfig(),
): { ok: true; config: PcScreenCaptureConfig } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'invalid_config' };
  }
  const input = raw as Record<string, unknown>;
  const enabled = typeof input.enabled === 'boolean' ? input.enabled : fallback.enabled;

  const rawScreenshot = input.screenshotShortcut !== undefined ? input.screenshotShortcut : fallback.screenshotShortcut;
  const screenshotShortcut = validateShortcutAccelerator(rawScreenshot);
  if (screenshotShortcut === null) {
    return { ok: false, error: 'invalid_screenshot_shortcut' };
  }

  const rawRecord = input.recordShortcut !== undefined ? input.recordShortcut : fallback.recordShortcut;
  const recordShortcut = validateShortcutAccelerator(rawRecord);
  if (recordShortcut === null) {
    return { ok: false, error: 'invalid_record_shortcut' };
  }

  if (
    screenshotShortcut
    && recordShortcut
    && screenshotShortcut.toLowerCase() === recordShortcut.toLowerCase()
  ) {
    return { ok: false, error: 'duplicate_shortcut' };
  }

  const rawTargetLang = typeof input.translateTargetLang === 'string'
    ? input.translateTargetLang.trim()
    : fallback.translateTargetLang;
  const translateTargetLang = rawTargetLang
    ? rawTargetLang.slice(0, PC_SCREEN_CAPTURE_LIMITS.maxTargetLangLen)
    : DEFAULT_TRANSLATE_TARGET_LANG;
  if (!/^[A-Za-z0-9_-]+$/u.test(translateTargetLang)) {
    return { ok: false, error: 'invalid_translate_target_lang' };
  }

  const rawEndpoint = typeof input.localLlmEndpoint === 'string'
    ? input.localLlmEndpoint.trim()
    : fallback.localLlmEndpoint;
  let localLlmEndpoint = '';
  if (rawEndpoint) {
    const validated = validateLoopbackHttpUrl(rawEndpoint);
    if (!validated) {
      return { ok: false, error: 'non_loopback_llm_endpoint' };
    }
    localLlmEndpoint = validated;
  }

  const rawModel = typeof input.localLlmModel === 'string'
    ? input.localLlmModel.trim()
    : fallback.localLlmModel;
  if (rawModel.length > PC_SCREEN_CAPTURE_LIMITS.maxModelNameLen || /[\u0000-\u001f\u007f]/u.test(rawModel)) {
    return { ok: false, error: 'invalid_local_llm_model' };
  }

  return {
    ok: true,
    config: {
      enabled,
      screenshotShortcut,
      recordShortcut,
      translateTargetLang,
      localLlmEndpoint,
      localLlmModel: rawModel,
    },
  };
}

export interface PcCaptureTargetScope {
  origin: string;
  accountUserId?: string | null;
  rendererEpoch: number;
}

export function getCaptureTargetKey(target: PcCaptureTargetSession): string {
  return [
    target.serverId,
    target.sessionName,
    target.isSub ? '1' : '0',
    target.relayOrigin ?? '',
    target.accountUserId ?? '',
  ].join('\0');
}

export interface PcCaptureCapabilitiesQuery {
  targetLang?: string;
  sourceLang?: string;
  sourceText?: string;
}

/**
 * Strictly verify that a resolved IP address string is a loopback address.
 * Accepts IPv4 127.0.0.0/8, IPv6 ::1, and IPv4-mapped ::ffff:127.0.0.0/8.
 * Rejects wildcard (0.0.0.0 / ::), LAN, link-local, and public addresses.
 */
export function isLoopbackIpAddress(rawIp: string): boolean {
  const cleaned = rawIp.trim().toLowerCase().replace(/^\[|\]$/gu, '');
  if (!cleaned) return false;
  if (cleaned === '::1' || cleaned === '0:0:0:0:0:0:0:1') return true;
  const v4 = cleaned.startsWith('::ffff:') ? cleaned.slice(7) : cleaned;
  const parts = v4.split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => (/^\d{1,3}$/u.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return false;
  return nums[0] === 127;
}

export function sanitizeTargetSessions(raw: unknown): PcCaptureTargetSession[] {
  if (!Array.isArray(raw)) return [];
  const out: PcCaptureTargetSession[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (out.length >= PC_SCREEN_CAPTURE_LIMITS.maxSessions) break;
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const serverId = typeof obj.serverId === 'string' ? obj.serverId.trim().slice(0, 128) : '';
    const sessionName = typeof obj.sessionName === 'string' ? obj.sessionName.trim().slice(0, 256) : '';
    if (!serverId || !sessionName) continue;
    const relayOrigin = typeof obj.relayOrigin === 'string' ? obj.relayOrigin.trim().slice(0, 256) || null : null;
    const accountUserId = typeof obj.accountUserId === 'string' ? obj.accountUserId.trim().slice(0, 128) || null : null;
    const entry: PcCaptureTargetSession = {
      serverId,
      serverName: typeof obj.serverName === 'string' ? obj.serverName.trim().slice(0, 128) || serverId : serverId,
      sessionName,
      label: typeof obj.label === 'string' ? obj.label.trim().slice(0, 256) || sessionName : sessionName,
      isSub: obj.isSub === true,
      isActive: obj.isActive === true,
      state: typeof obj.state === 'string' ? obj.state.trim().slice(0, 64) || 'unknown' : 'unknown',
      parentSessionName: typeof obj.parentSessionName === 'string' ? obj.parentSessionName.trim().slice(0, 256) || null : null,
      relayOrigin,
      accountUserId,
    };
    const key = getCaptureTargetKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}
