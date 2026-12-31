import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname as osHostname, tmpdir as osTmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { guardChildStdin, safeWriteChildStdin } from './child-stdin.js';
import {
  createRateLimitedHelperErrorLogger,
  formatSpeechHelperExitCode,
  GLOBAL_VOICE_IPC_CHANNELS,
  isWinNtStatusCode,
  sliceUnicodeSafe,
} from './global-voice.js';
export { createRateLimitedHelperErrorLogger, formatSpeechHelperExitCode };
import { isTrustedTopLevelFrameEvent } from './security.js';

const REMOTE_VOICE_MAX_PCM_CHUNK_BYTES = 64 * 1024;
const PC_LOCAL_MAX_PREFILL_PCM_BYTES = 16_000 * 30 * 2; // 30s @ 16kHz Int16 = 960KB
const PC_LOCAL_MAX_FINALIZE_PCM_BYTES = 16_000 * 60 * 2; // 60s @ 16kHz Int16 = 1.92MB
const REMOTE_VOICE_SAFE_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;
const REMOTE_VOICE_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const REMOTE_VOICE_MAX_DEVICE_NAME_CHARS = 64;
const GENERIC_PC_DEVICE_NAME_RE = /^(?:localhost(?:\.localdomain)?|127\.0\.0\.1|::1)$/i;
const PC_VOICE_HOTWORDS_MAX_TERMS = 60;
const PC_VOICE_HOTWORDS_MAX_TERM_CHARS = 64;
const PC_VOICE_HOTWORDS_MAX_CONTEXT_CHARS = 1000;

export function normalizePcAppVoiceHotwordsTerms(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const kept: string[] = [];
  const seen = new Set<string>();
  let totalChars = 0;
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    if (kept.length >= PC_VOICE_HOTWORDS_MAX_TERMS) break;
    const clean = item
      .replace(/[\u0000-\u001F\u007F]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, PC_VOICE_HOTWORDS_MAX_TERM_CHARS)
      .trim();
    if (!clean) continue;
    const key = /^[\x20-\x7E]+$/.test(clean) ? clean.toLowerCase() : clean;
    if (seen.has(key)) continue;
    const sepLen = kept.length === 0 ? 0 : 2;
    if (totalChars + sepLen + clean.length > PC_VOICE_HOTWORDS_MAX_CONTEXT_CHARS) continue;
    seen.add(key);
    kept.push(clean);
    totalChars += sepLen + clean.length;
  }
  return kept.length > 0 ? kept : undefined;
}

export function normalizePcAppVoiceHotwordsContext(raw: unknown): string | undefined {
  const kept = normalizePcAppVoiceHotwordsTerms(raw);
  return kept ? kept.join(', ') : undefined;
}

export function normalizePcAppDeviceName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.(?:localdomain|local|lan)$/i, '')
    .trim();
  if (!cleaned || GENERIC_PC_DEVICE_NAME_RE.test(cleaned)) return undefined;
  const bounded = cleaned.slice(0, REMOTE_VOICE_MAX_DEVICE_NAME_CHARS).trim();
  return bounded || undefined;
}

function pickFirstValidPcAppDeviceName(...candidates: unknown[]): string | undefined {
  for (const candidate of candidates) {
    const normalized = normalizePcAppDeviceName(candidate);
    if (normalized) return normalized;
  }
  return undefined;
}

function readDarwinScutilValue(key: 'ComputerName' | 'LocalHostName'): Promise<string | null> {
  return new Promise((resolveOut) => {
    try {
      execFile('scutil', ['--get', key], { encoding: 'utf8', timeout: 1_500, windowsHide: true }, (err, stdout) => {
        if (err || typeof stdout !== 'string') {
          resolveOut(null);
          return;
        }
        const trimmed = stdout.trim();
        resolveOut(trimmed || null);
      });
    } catch {
      resolveOut(null);
    }
  });
}

function isValidRemoteVoiceId(value: unknown): value is string {
  return typeof value === 'string' && REMOTE_VOICE_SAFE_ID_RE.test(value);
}

function isValidPcmBase64Chunk(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length % 4 !== 0 || !REMOTE_VOICE_BASE64_RE.test(trimmed)) return false;
  const padding = trimmed.endsWith('==') ? 2 : trimmed.endsWith('=') ? 1 : 0;
  const bytes = (trimmed.length / 4) * 3 - padding;
  return bytes > 0 && bytes % 2 === 0 && bytes <= REMOTE_VOICE_MAX_PCM_CHUNK_BYTES;
}

function summarizeRemotePcmChunk(pcmBase64: string): { byteLength: number; nonSilent: boolean } {
  const buf = Buffer.from(pcmBase64.trim(), 'base64');
  let sumSq = 0;
  const sampleCount = Math.floor(buf.byteLength / 2);
  for (let i = 0; i < sampleCount; i++) {
    const sample = buf.readInt16LE(i * 2) / 32768;
    sumSq += sample * sample;
  }
  const rms = sampleCount > 0 ? Math.sqrt(sumSq / sampleCount) : 0;
  return {
    byteLength: buf.byteLength,
    nonSilent: rms > 0.002,
  };
}

function decodeBase64PcmBuffer(raw: string, maxBytes: number): Buffer | null {
  const trimmed = raw.trim();
  if (!trimmed) return Buffer.alloc(0);
  if (trimmed.length % 4 !== 0 || !REMOTE_VOICE_BASE64_RE.test(trimmed)) return null;
  // Validate/bound on the encoded string BEFORE allocating a Buffer so oversized inputs never spike heap.
  // Align tail slice start to an 8-char base64 boundary (6 decoded bytes = 3 exact Int16LE samples).
  const maxEncodedChars = Math.floor(maxBytes / 6) * 8;
  let boundedB64 = trimmed;
  if (trimmed.length > maxEncodedChars && maxEncodedChars > 0) {
    const rawStart = trimmed.length - maxEncodedChars;
    const alignedStart = Math.ceil(rawStart / 8) * 8;
    boundedB64 = trimmed.slice(alignedStart);
    if (!boundedB64) return null;
  }
  const buf = Buffer.from(boundedB64, 'base64');
  if (buf.length === 0 || buf.length % 2 !== 0) return null;
  return buf.length > maxBytes ? buf.subarray(buf.length - maxBytes) : buf;
}

function splitPcmBufferIntoBase64Chunks(bounded: Buffer): string[] {
  if (bounded.length === 0) return [];
  const chunks: string[] = [];
  for (let offset = 0; offset < bounded.length; offset += REMOTE_VOICE_MAX_PCM_CHUNK_BYTES) {
    chunks.push(bounded.subarray(offset, Math.min(bounded.length, offset + REMOTE_VOICE_MAX_PCM_CHUNK_BYTES)).toString('base64'));
  }
  return chunks;
}

function formatRemoteVoiceModelLabel(choice: PcAppSpeechModelChoice): PcAppRemoteVoiceModelLabel | null {
  if (choice === 'qwen3-1.7b') return 'Qwen3-ASR 1.7B';
  if (choice === 'qwen3-0.6b') return 'Qwen3-ASR 0.6B';
  return null;
}

const REMOTE_SESSION_STOP_DRAIN_WAIT_MS = 1_000;

const PC_APP_REMOTE_ERROR_ALLOWLIST = new Set<string>([
  'provider_offline',
  'provider_not_ready',
  'provider_busy',
  'invalid_frame',
  'chunk_too_large',
  'session_timeout',
  'session_not_found',
  'unauthorized',
  'helper_error',
]);

const REMOTE_WORKER_WRITE_ERRNO_ALLOWLIST = new Set<string>([
  'EPIPE',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_WRITE_AFTER_END',
  'EINVAL',
  'ECONNRESET',
  'EBADF',
  'EIO',
  'EAGAIN',
]);

const MAX_FALLBACK_REASON_LOG_CHARS = 120;

function sanitizeVoiceFallbackReason(reason: unknown): string | undefined {
  if (typeof reason !== 'string') return undefined;
  const cleaned = reason
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > MAX_FALLBACK_REASON_LOG_CHARS
    ? cleaned.slice(0, MAX_FALLBACK_REASON_LOG_CHARS)
    : cleaned;
}

function sanitizeRemoteVoiceErrorCode(code: unknown): string {
  if (typeof code === 'string') {
    const trimmed = code.trim();
    if (PC_APP_REMOTE_ERROR_ALLOWLIST.has(trimmed)) {
      return trimmed;
    }
  }
  return 'helper_error';
}
import {
  choiceToSpeechVariant,
  getSpeechModelManifests,
  isValidSpeechModelChoice,
  PcAppSpeechModelDownloader,
  PcAppSpeechModelStore,
  WIN32_GPU_MIN_VRAM_MB,
  type PcAppSpeechModelChoice,
  type PcAppSpeechModelManifest,
  type PcAppSpeechModelStatus,
  type PcAppSpeechVariant,
} from './speech-models.js';

export const PC_APP_VOICE_CHANNELS = Object.freeze({
  getPermissions: 'imcodes:pc-voice:get-permissions',
  requestPermissions: 'imcodes:pc-voice:request-permissions',
  openPrivacySettings: 'imcodes:pc-voice:open-privacy-settings',
  startListening: 'imcodes:pc-voice:start',
  stopListening: 'imcodes:pc-voice:stop',
  finalizePcmListening: 'imcodes:pc-voice:finalize-pcm',
  getSpeechModel: 'imcodes:pc-voice:get-speech-model',
  setSpeechModel: 'imcodes:pc-voice:set-speech-model',
  getSpeechModelStatus: 'imcodes:pc-voice:get-speech-model-status',
  getInputDevices: 'imcodes:pc-voice:get-input-devices',
  getInputDevice: 'imcodes:pc-voice:get-input-device',
  setInputDevice: 'imcodes:pc-voice:set-input-device',
  event: 'imcodes:pc-voice:event',
  getRemoteProviderInfo: 'imcodes:pc-voice:get-remote-provider-info',
  startRemoteSession: 'imcodes:pc-voice:start-remote-session',
  pushRemotePcm: 'imcodes:pc-voice:push-remote-pcm',
  stopRemoteSession: 'imcodes:pc-voice:stop-remote-session',
  remoteEvent: 'imcodes:pc-voice:remote-event',
  setActiveTarget: GLOBAL_VOICE_IPC_CHANNELS.setActiveTarget,
  sendToActive: GLOBAL_VOICE_IPC_CHANNELS.sendToActive,
  ackSendToActive: GLOBAL_VOICE_IPC_CHANNELS.ackSendToActive,
  setEnginePreference: GLOBAL_VOICE_IPC_CHANNELS.setEnginePreference,
  globalDictationCommand: GLOBAL_VOICE_IPC_CHANNELS.globalDictationCommand,
  globalDictationEvent: GLOBAL_VOICE_IPC_CHANNELS.globalDictationEvent,
  ackGlobalDictation: GLOBAL_VOICE_IPC_CHANNELS.ackGlobalDictation,
} as const);

export type PcAppRemoteVoiceModelChoice = 'qwen3-0.6b' | 'qwen3-1.7b';
export type PcAppRemoteVoiceModelLabel = 'Qwen3-ASR 0.6B' | 'Qwen3-ASR 1.7B';

export interface PcAppRemoteVoiceProviderInfo {
  deviceId: string;
  deviceName?: string;
  hostname?: string;
  localServerId?: string;
  model: PcAppRemoteVoiceModelChoice;
  modelLabel: PcAppRemoteVoiceModelLabel;
  ready: boolean;
  busy: boolean;
}

export type PcAppRemoteVoiceEvent =
  | { type: 'provider.info'; info: PcAppRemoteVoiceProviderInfo | null }
  | { type: 'voice.session.ready'; sessionId: string }
  | { type: 'voice.session.result'; sessionId: string; text: string; isFinal: boolean }
  | { type: 'voice.session.end'; sessionId: string }
  | { type: 'voice.session.error'; sessionId: string; code: string };

export interface PcAppInputDevice {
  uid: string;
  name: string;
  transport: string;
  isDefault: boolean;
  isPhysical: boolean;
  clamshellClosed?: boolean;
}

export type PcAppMediaAccessStatus = 'not-determined' | 'granted' | 'denied' | 'restricted' | 'unknown';
export type PcAppPrivacyTarget = 'microphone' | 'speech';

export interface PcAppVoicePermissions {
  mic: PcAppMediaAccessStatus;
  speech: PcAppMediaAccessStatus | 'unavailable';
  platform: NodeJS.Platform;
  nativeSpeechAvailable: boolean;
}

export type PcAppVoiceEvent =
  | { type: 'loading'; variant?: string }
  | { type: 'ready'; variant?: string }
  | { type: 'start' }
  | { type: 'level'; value: number }
  | { type: 'result'; text: string; isFinal: boolean }
  | { type: 'error'; code: string; target?: 'mic' | 'speech'; message?: string }
  | { type: 'end' };

export interface PcAppIpcFrameLike {
  url?: string;
  origin?: string;
  detached?: boolean;
  parent?: PcAppIpcFrameLike | null;
  top?: PcAppIpcFrameLike | null;
  framesInSubtree?: readonly PcAppIpcFrameLike[];
  isDestroyed?: () => boolean;
  executeJavaScript?: (code: string, userGesture?: boolean) => Promise<unknown>;
}

export interface PcAppIpcInvokeEventLike {
  sender: unknown;
  senderFrame?: PcAppIpcFrameLike | null;
}

export interface PcAppIpcMainLike {
  handle(
    channel: string,
    listener: (event: PcAppIpcInvokeEventLike, ...args: unknown[]) => Promise<unknown> | unknown,
  ): void;
  removeHandler?(channel: string): void;
}

export interface PcAppVoiceControllerDeps {
  platform: NodeJS.Platform;
  arch?: string;
  userDataDir: string;
  speechModelsDir?: string;
  resourcesPath?: string;
  speechHelperPath?: string;
  winSpeechHelperPath?: string;
  linuxSpeechHelperPath?: string;
  mlxHelperPath?: string;
  winProvider?: 'auto' | 'directml' | 'cpu';
  linuxProvider?: 'auto' | 'cuda' | 'cpu';
  isMainWebContents: (sender: unknown) => boolean;
  getCurrentTrustedOrigin: () => string | null;
  getActiveOrigin: () => string | null;
  getTrustedOrigins: () => ReadonlySet<string>;
  getSenderUrl: () => string;
  sendToRenderer: (channel: string, payload: PcAppVoiceEvent | PcAppRemoteVoiceEvent) => void;
  getMediaAccessStatus?: (mediaType: 'microphone') => PcAppMediaAccessStatus;
  askForMediaAccess?: (mediaType: 'microphone') => Promise<boolean>;
  openSystemUrl?: (url: string) => Promise<void> | void;
  runHelperSync?: (binPath: string, args: string[]) => string;
  runHelperAsync?: (binPath: string, args: string[]) => Promise<string>;
  spawnHelper?: (binPath: string, args: string[]) => ChildProcess;
  buildDevHelper?: (outPath: string) => string | null;
  isMlxSupported?: boolean | (() => Promise<boolean> | boolean);
  fetchModel?: typeof fetch;
  mirrorOrigins?: readonly string[] | null;
  customMirrors?: readonly string[] | string | null;
  manifests?: Record<PcAppSpeechVariant, PcAppSpeechModelManifest>;
  locale?: string;
  timeZone?: string;
  onSpeechModelStatusChanged?: (status: PcAppSpeechModelStatus) => void;
  onInputDevicesChanged?: (devices: PcAppInputDevice[], selectedUid: string) => void;
  onVoiceEvent?: (event: PcAppVoiceEvent) => void;
  useResidentMlxWorker?: boolean;
  remoteSessionIdleTimeoutMs?: number;
  resolveDeviceName?: () => Promise<string | null> | string | null;
  resolveHostname?: () => Promise<string | null> | string | null;
  resolveDeviceIdentity?: () => Promise<{ deviceName?: string | null; hostname?: string | null }> | { deviceName?: string | null; hostname?: string | null };
  readDarwinSysctlValue?: (key: 'ComputerName' | 'LocalHostName') => Promise<string | null>;
  getEnvComputerName?: () => string | undefined;
  getOsHostname?: () => string;
  getLocalBoundServerId?: () => string | null;
}

const MAC_PRIVACY_URLS: Record<PcAppPrivacyTarget, string> = {
  microphone: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
  speech: 'x-apple.systempreferences:com.apple.preference.security?Privacy_SpeechRecognition',
};

export function resolvePrivacySettingsUrl(platform: NodeJS.Platform, target: unknown): string | null {
  if (target !== 'microphone' && target !== 'speech') return null;
  if (platform === 'darwin') {
    return MAC_PRIVACY_URLS[target];
  }
  if (platform === 'win32' && target === 'microphone') {
    return 'ms-settings:privacy-microphone';
  }
  return null;
}

function mapHelperStatus(raw: unknown): PcAppMediaAccessStatus {
  switch (raw) {
    case 'authorized':
    case 'granted':
      return 'granted';
    case 'denied':
      return 'denied';
    case 'restricted':
      return 'restricted';
    case 'not-determined':
      return 'not-determined';
    default:
      return 'unknown';
  }
}

function defaultRunHelperAsync(binPath: string, args: string[]): Promise<string> {
  return new Promise((resolveOut, rejectOut) => {
    execFile(binPath, args, { encoding: 'utf8', timeout: 35_000 }, (err, stdout) => {
      if (err) {
        rejectOut(err);
        return;
      }
      resolveOut(stdout);
    });
  });
}

function defaultBuildDevHelper(outPath: string, arch = process.arch === 'x64' ? 'x86_64' : 'arm64'): string | null {
  if (process.platform !== 'darwin' || process.env.VITEST) return null;
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(moduleDir, '../../native/imcodes-speech.swift'),
    resolve(moduleDir, '../native/imcodes-speech.swift'),
  ];
  const srcPath = candidates.find((p) => existsSync(p));
  if (!srcPath) return null;
  try {
    mkdirSync(dirname(outPath), { recursive: true });
    execFileSync(
      'swiftc',
      [
        '-O',
        '-target',
        `${arch}-apple-macosx12.0`,
        '-framework',
        'Cocoa',
        '-framework',
        'CoreGraphics',
        '-framework',
        'ApplicationServices',
        '-framework',
        'IOKit',
        srcPath,
        '-o',
        outPath,
      ],
      {
        stdio: 'pipe',
        timeout: 60_000,
      },
    );
    chmodSync(outPath, 0o755);
    try {
      execFileSync(
        'codesign',
        ['--force', '--sign', '-', '-i', 'codes.im.pc', outPath],
        { stdio: 'pipe', timeout: 15_000 },
      );
    } catch (err) {
      if (!(err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT')) {
        throw err;
      }
    }
    return outPath;
  } catch {
    return null;
  }
}

const POST_EXIT_STDIO_DRAIN_GRACE_MS = 2_000;
const STDERR_ONLY_POST_STDOUT_GRACE_MS = 25;

function isTrackableReadableStream(stream: NodeJS.ReadableStream | null | undefined): boolean {
  if (!stream) return false;
  const candidate = stream as { readableEnded?: unknown };
  // Real Node.js Readable streams (pipes / PassThrough) expose boolean readableEnded.
  // Plain EventEmitter test mocks omit it, so exit settles immediately for those mocks.
  return typeof candidate.readableEnded === 'boolean';
}

type ChildMonitorFinalizeReason = 'completed' | 'error' | 'timeout' | 'drain_timeout' | 'abort';

interface ChildMonitorFinalizeInfo {
  reason: ChildMonitorFinalizeReason;
  exited: boolean;
  stdoutEnded: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
}

function resolveChildMonitorFailureEvent(
  info: ChildMonitorFinalizeInfo,
  stderrText: string,
  allowExitFailure: boolean,
  platform: NodeJS.Platform = process.platform,
): Extract<PcAppVoiceEvent, { type: 'error' }> | null {
  if (info.reason === 'abort') return null;
  if (allowExitFailure && info.error) {
    return {
      type: 'error',
      code: 'helper_spawn_failed',
      message: info.error.message,
    };
  }
  if (allowExitFailure && info.exited && ((info.code !== null && info.code !== 0) || info.signal !== null)) {
    const showExitCode = isWinNtStatusCode(info.code, platform);
    const formattedCode = showExitCode ? formatSpeechHelperExitCode(info.code, info.signal, platform) : '';
    let message: string | undefined;
    if (stderrText && formattedCode) {
      const suffix = ` (exit ${formattedCode})`;
      const maxStderr = Math.max(0, 512 - suffix.length);
      const boundedStderr = stderrText.length > maxStderr
        ? stderrText.slice(stderrText.length - maxStderr)
        : stderrText;
      message = `${boundedStderr}${suffix}`;
    } else if (stderrText) {
      message = stderrText;
    } else if (formattedCode) {
      message = `Speech helper exited with code ${formattedCode}`;
    }
    return {
      type: 'error',
      code: 'helper_exited',
      ...(message ? { message } : {}),
    };
  }
  if ((info.reason === 'drain_timeout' || info.reason === 'timeout') && info.exited && !info.stdoutEnded) {
    return {
      type: 'error',
      code: 'helper_drain_timeout',
      message: 'Speech helper output stream did not close before drain deadline',
    };
  }
  return null;
}

interface ChildProcessMonitor {
  abort: () => void;
  finalizeTimeout: () => void;
  addFinalizeWaiter: (fn: () => void) => void;
  isFinalized: () => boolean;
  hasExited: () => boolean;
}

function attachChildProcessMonitor(
  proc: ChildProcess,
  callbacks: {
    onStdoutText: (text: string) => void;
    onStdoutFlush: (tail: string) => void;
    onStderrText: (text: string) => void;
    onExitObserved?: (code: number | null, signal: NodeJS.Signals | null) => void;
    onErrorObserved?: (err: Error) => void;
    onFinalize: (info: ChildMonitorFinalizeInfo) => void;
  },
): ChildProcessMonitor {
  const stdoutDecoder = new StringDecoder('utf8');
  const stderrDecoder = new StringDecoder('utf8');
  let stdoutFlushed = false;
  let stderrFlushed = false;
  let stdoutEnded =
    !isTrackableReadableStream(proc.stdout)
    || Boolean(
      (proc.stdout as { readableEnded?: boolean; destroyed?: boolean })?.readableEnded
      || (proc.stdout as { destroyed?: boolean })?.destroyed,
    );
  let stderrEnded =
    !isTrackableReadableStream(proc.stderr)
    || Boolean(
      (proc.stderr as { readableEnded?: boolean; destroyed?: boolean })?.readableEnded
      || (proc.stderr as { destroyed?: boolean })?.destroyed,
    );
  let exited = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let spawnError: Error | undefined;
  let finalized = false;
  let postExitDrainTimer: ReturnType<typeof setTimeout> | null = null;
  let stderrGraceTimer: ReturnType<typeof setTimeout> | null = null;
  const finalizeWaiters: Array<() => void> = [];

  const clearTimers = () => {
    if (postExitDrainTimer !== null) {
      clearTimeout(postExitDrainTimer);
      postExitDrainTimer = null;
    }
    if (stderrGraceTimer !== null) {
      clearTimeout(stderrGraceTimer);
      stderrGraceTimer = null;
    }
  };

  const flushStdout = () => {
    if (stdoutFlushed) return;
    stdoutFlushed = true;
    const tail = stdoutDecoder.end();
    callbacks.onStdoutFlush(tail);
  };

  const flushStderr = () => {
    if (stderrFlushed) return;
    stderrFlushed = true;
    const tail = stderrDecoder.end();
    if (tail) callbacks.onStderrText(tail);
  };

  const finalize = (reason: ChildMonitorFinalizeReason, err?: Error) => {
    if (finalized) return;
    finalized = true;
    clearTimers();
    if (reason !== 'abort') {
      flushStdout();
      flushStderr();
    }
    callbacks.onFinalize({
      reason,
      exited,
      stdoutEnded,
      code: exitCode,
      signal: exitSignal,
      error: err ?? spawnError,
    });
    while (finalizeWaiters.length > 0) {
      finalizeWaiters.shift()!();
    }
  };

  const maybeFinalizeAfterExit = () => {
    if (finalized || !exited) return;
    if (stdoutEnded && stderrEnded) {
      finalize(spawnError ? 'error' : 'completed');
      return;
    }
    if (stdoutEnded && !stderrEnded && stderrGraceTimer === null) {
      stderrGraceTimer = setTimeout(() => {
        stderrGraceTimer = null;
        finalize(spawnError ? 'error' : 'completed');
      }, STDERR_ONLY_POST_STDOUT_GRACE_MS);
      if (typeof stderrGraceTimer.unref === 'function') stderrGraceTimer.unref();
    }
  };

  const armPostExitDrainGuard = () => {
    if (finalized || postExitDrainTimer !== null) return;
    postExitDrainTimer = setTimeout(() => {
      postExitDrainTimer = null;
      finalize(spawnError ? 'error' : 'drain_timeout');
    }, POST_EXIT_STDIO_DRAIN_GRACE_MS);
    if (typeof postExitDrainTimer.unref === 'function') postExitDrainTimer.unref();
  };

  proc.stderr?.on('data', (chunk: Buffer | string) => {
    if (finalized) return;
    callbacks.onStderrText(typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk));
  });
  proc.stderr?.once('end', () => {
    if (finalized) return;
    flushStderr();
    stderrEnded = true;
    maybeFinalizeAfterExit();
  });

  proc.stdout?.on('data', (chunk: Buffer | string) => {
    if (finalized) return;
    callbacks.onStdoutText(typeof chunk === 'string' ? chunk : stdoutDecoder.write(chunk));
  });
  proc.stdout?.once('end', () => {
    if (finalized) return;
    flushStdout();
    stdoutEnded = true;
    maybeFinalizeAfterExit();
  });

  proc.once('exit', (code, signal) => {
    exited = true;
    exitCode = code ?? null;
    exitSignal = signal ?? null;
    callbacks.onExitObserved?.(exitCode, exitSignal);
    maybeFinalizeAfterExit();
    if (!finalized) {
      armPostExitDrainGuard();
    }
  });

  proc.once('close', (code, signal) => {
    if (!exited) {
      exited = true;
      exitCode = code ?? null;
      exitSignal = signal ?? null;
      callbacks.onExitObserved?.(exitCode, exitSignal);
    }
    stdoutEnded = true;
    stderrEnded = true;
    finalize(spawnError ? 'error' : 'completed');
  });

  proc.once('error', (err) => {
    spawnError = err;
    exited = true;
    callbacks.onErrorObserved?.(err);
    maybeFinalizeAfterExit();
    if (!finalized) {
      armPostExitDrainGuard();
    }
  });

  return {
    abort: () => finalize('abort'),
    finalizeTimeout: () => finalize('timeout'),
    addFinalizeWaiter: (fn: () => void) => {
      if (finalized) {
        fn();
        return;
      }
      finalizeWaiters.push(fn);
    },
    isFinalized: () => finalized,
    hasExited: () => exited,
  };
}

export function createPcAppVoiceController(deps: PcAppVoiceControllerDeps) {
  const isDarwin = deps.platform === 'darwin';
  const isWin32 = deps.platform === 'win32';
  const isLinux = deps.platform === 'linux';
  const isOnnxPlatform = isWin32 || isLinux;
  let activeChild: ChildProcess | null = null;
  let activeChildIsMlx = false;
  let activeChildSource: 'in-app' | 'global' | undefined;
  let activeChildOnEvent: ((event: PcAppVoiceEvent) => void) | undefined;
  let activeChildMonitor: ChildProcessMonitor | null = null;
  let activeStopTimer: ReturnType<typeof setTimeout> | null = null;
  let cachedDevHelperPath: string | null = null;
  let cachedMlxSupport: boolean | null =
    !isDarwin || (deps.arch ?? process.arch) !== 'arm64' ? false : null;
  let cachedWinOnnxSupport: boolean | null = isOnnxPlatform ? null : false;
  let cachedWinGpuName: string | null = null;
  let cachedWinVramMb: number | null = null;
  const requestedProviderPolicy: 'auto' | 'directml' | 'cuda' | 'cpu' = isLinux
    ? (deps.linuxProvider ?? 'auto')
    : (deps.winProvider ?? 'auto');
  let cachedWinProvider: 'directml' | 'cuda' | 'cpu' = isLinux
    ? (deps.linuxProvider === 'cuda' ? 'cuda' : 'cpu')
    : (deps.winProvider === 'directml' ? 'directml' : 'cpu');
  let cachedWinAdapterIndex: number | null = null;
  let lastProgressNotifiedBucket = -1;
  let lastProgressNotifiedState: PcAppSpeechModelStatus['state'] | null = null;
  let lastProgressNotifiedDownloading: PcAppSpeechVariant | null = null;
  let lastProgressNotifiedMlx: boolean | null = isOnnxPlatform ? cachedWinOnnxSupport : cachedMlxSupport;
  let lastProgressNotifiedAt = 0;

  interface ActiveWorkerUtterance {
    source?: 'in-app' | 'global' | 'remote';
    sessionId?: string;
    remoteEnded?: boolean;
    stopRequested?: boolean;
    drainingExit?: boolean;
    ownerWorker?: ResidentMlxWorker;
    onEvent?: (event: PcAppVoiceEvent) => void;
    loggedFirstLevel: boolean;
    loggedFirstResult: boolean;
    remoteChunkCount?: number;
    remoteNonSilentChunkCount?: number;
    remoteLastResultLen?: number;
    waitersForEnd: Array<() => void>;
  }

  interface ResidentMlxWorker {
    proc: ChildProcess;
    variant: PcAppSpeechVariant;
    modelDir: string;
    state: 'starting' | 'loading' | 'ready' | 'stopping';
    stdoutBuffer: string;
    stderrBuffer: string;
    utterance: ActiveWorkerUtterance | null;
    awaitingAbortedEnd?: boolean;
    monitor?: ChildProcessMonitor;
    monitorFinalized?: boolean;
    abortedEndWait: {
      promise: Promise<boolean>;
      resolve: (drained: boolean) => void;
      timer: ReturnType<typeof setTimeout>;
    } | null;
    killTimer: ReturnType<typeof setTimeout> | null;
  }

  const SYSTEM_SPEECH_STOP_TIMEOUT_MS = 2_200;
  // Local Qwen3-ASR trailing segment drain / CPU ONNX finalize safety timeout.
  const QWEN_LOCAL_FINALIZE_TIMEOUT_MS = 45_000;
  // Bounded wait for an aborted resident worker to emit its terminating `end` before isolating it cleanly.
  const ABORT_END_DRAIN_TIMEOUT_MS = 250;
  const DEFAULT_REMOTE_SESSION_IDLE_TIMEOUT_MS = 30_000;
  const remoteSessionIdleTimeoutMs =
    typeof deps.remoteSessionIdleTimeoutMs === 'number'
    && Number.isFinite(deps.remoteSessionIdleTimeoutMs)
    && deps.remoteSessionIdleTimeoutMs > 0
      ? deps.remoteSessionIdleTimeoutMs
      : DEFAULT_REMOTE_SESSION_IDLE_TIMEOUT_MS;
  let mlxWorker: ResidentMlxWorker | null = null;
  let activeWorkerUtterance: ActiveWorkerUtterance | null = null;
  let startRequestSeq = 0;
  let rendererEpoch = 0;
  interface PendingStartRequest {
    seq: number;
    source?: 'in-app' | 'global';
    rendererEpoch?: number;
    finalizeOnly: boolean;
    aborted: boolean;
    onEvent?: (event: PcAppVoiceEvent) => void;
    endNotified?: boolean;
    wakeOnCancel?: () => void;
  }
  let pendingStartRequest: PendingStartRequest | null = null;
  interface PendingRemoteStart {
    sessionId: string;
    aborted: boolean;
    wakeOnCancel?: () => void;
  }
  const pendingRemoteStarts = new Map<string, PendingRemoteStart>();
  let activeRemoteSession: { sessionId: string; utt: ActiveWorkerUtterance } | null = null;
  let remoteStopTimer: ReturnType<typeof setTimeout> | null = null;
  let remoteIdleTimer: ReturnType<typeof setTimeout> | null = null;
  let workerSpawnInFlight: { variant: PcAppSpeechVariant; promise: Promise<ResidentMlxWorker | null> } | null = null;
  let serveUnsupported = false;
  let localBackendPermanentlyUnavailable = false;
  let controllerDisposed = false;
  let lastRemoteInfoSignature = '';
  let remoteBridgeActivated = false;
  let resolvedDeviceName: string | undefined;
  let resolvedHostname: string | undefined;
  let deviceNameResolved = false;
  let deviceNamePromise: Promise<string | undefined> | null = null;
  const remoteSubscribers = new Set<(event: PcAppRemoteVoiceEvent) => void>();

  const voiceDeviceIdPath = join(deps.userDataDir, 'voice-device-id.json');
  const loadOrCreateVoiceDeviceId = (): string => {
    try {
      const raw = readFileSync(voiceDeviceIdPath, 'utf8');
      const parsed = JSON.parse(raw) as { version?: unknown; deviceId?: unknown } | null;
      if (parsed && parsed.version === 1 && isValidRemoteVoiceId(parsed.deviceId)) {
        return parsed.deviceId;
      }
    } catch {
      // Generate a new persistent UUID below.
    }
    const generated = randomUUID();
    const tmpPath = `${voiceDeviceIdPath}.tmp-${process.pid}-${Date.now()}`;
    try {
      mkdirSync(deps.userDataDir, { recursive: true, mode: 0o700 });
      writeFileSync(tmpPath, JSON.stringify({ version: 1, deviceId: generated }, null, 2), { encoding: 'utf8', mode: 0o600 });
      renameSync(tmpPath, voiceDeviceIdPath);
    } catch {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Fail soft when userDataDir is unwritable.
      }
    }
    return generated;
  };
  const voiceDeviceId = loadOrCreateVoiceDeviceId();

  const shouldUseResidentMlxWorker = (): boolean =>
    !controllerDisposed && !serveUnsupported && (deps.useResidentMlxWorker ?? (deps.spawnHelper === undefined));

  const modelStore = new PcAppSpeechModelStore(deps.userDataDir);
  const loadedModel = modelStore.load(isOnnxPlatform ? 'qwen3-0.6b' : 'system');
  let selectedModel: PcAppSpeechModelChoice = loadedModel;
  let pendingStartupModel: Exclude<PcAppSpeechModelChoice, 'system'> | null =
    loadedModel !== 'system' ? loadedModel : null;
  const inputDeviceStorePath = join(deps.userDataDir, 'speech-input-device.json');
  const loadSelectedInputDevice = (): string => {
    try {
      const raw = readFileSync(inputDeviceStorePath, 'utf8');
      const parsed = JSON.parse(raw) as { version?: unknown; uid?: unknown } | null;
      if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) return 'auto';
      const uid = typeof parsed.uid === 'string' ? parsed.uid.trim() : '';
      return uid || 'auto';
    } catch {
      return 'auto';
    }
  };
  const saveSelectedInputDevice = (uid: string): void => {
    const tmpPath = `${inputDeviceStorePath}.tmp-${process.pid}-${Date.now()}`;
    try {
      mkdirSync(deps.userDataDir, { recursive: true, mode: 0o700 });
      writeFileSync(tmpPath, JSON.stringify({ version: 1, uid }, null, 2), { encoding: 'utf8', mode: 0o600 });
      renameSync(tmpPath, inputDeviceStorePath);
    } catch {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Fail soft when userDataDir is unwritable.
      }
    }
  };
  let selectedInputDevice: string = loadSelectedInputDevice();
  let cachedInputDevices: PcAppInputDevice[] = [];
  type VariantDownloadMeta = {
    state: 'idle' | 'downloading' | 'ready' | 'failed';
    progress: number;
    downloadedBytes: number;
    totalBytes: number;
    error?: string;
  };
  let downloadingVariant: PcAppSpeechVariant | null = null;
  let targetModelAfterDownload: Exclude<PcAppSpeechModelChoice, 'system'> | null = null;
  let lastStatusVariant: PcAppSpeechVariant | null = null;

  const voiceLogPath = join(deps.userDataDir, 'voice.log');
  const VOICE_LOG_MAX_BYTES = 64 * 1024;
  const appendVoiceLog = (message: string): void => {
    try {
      mkdirSync(dirname(voiceLogPath), { recursive: true });
      const clean = message.replaceAll('\r', ' ').replaceAll('\n', ' | ').slice(0, 2048);
      const entry = `[${new Date().toISOString()}] ${clean}\n`;
      if (existsSync(voiceLogPath)) {
        const st = statSync(voiceLogPath);
        if (st.size + Buffer.byteLength(entry) > VOICE_LOG_MAX_BYTES) {
          const prev = readFileSync(voiceLogPath, 'utf8');
          const keepBytes = Math.max(0, Math.floor(VOICE_LOG_MAX_BYTES / 2));
          const tail = Buffer.from(prev, 'utf8').subarray(-keepBytes).toString('utf8');
          const firstNewline = tail.indexOf('\n');
          const trimmed = firstNewline >= 0 ? tail.slice(firstNewline + 1) : tail;
          writeFileSync(voiceLogPath, `${trimmed}${entry}`, 'utf8');
          return;
        }
      }
      appendFileSync(voiceLogPath, entry, 'utf8');
    } catch {
      // Best-effort diagnostics must never throw or block voice input.
    }
  };

  const { logInvocationError } = createRateLimitedHelperErrorLogger(appendVoiceLog, deps.platform);

  const resolveWinSpeechHelperPath = (): string | null => {
    if (!isWin32) return null;
    if (deps.winSpeechHelperPath) return deps.winSpeechHelperPath;
    if (deps.speechHelperPath && deps.speechHelperPath.toLowerCase().endsWith('.exe')) {
      return deps.speechHelperPath;
    }
    if (deps.resourcesPath) {
      const packaged = join(deps.resourcesPath, 'imcodes-speech-win.exe');
      if (existsSync(packaged)) return packaged;
    }
    const moduleDir = dirname(fileURLToPath(import.meta.url));
    const candidates = [
      resolve(moduleDir, '../../native/win/build/Release/imcodes-speech-win.exe'),
      resolve(moduleDir, '../../native/win/build/imcodes-speech-win.exe'),
      resolve(moduleDir, '../native/win/build/Release/imcodes-speech-win.exe'),
      resolve(moduleDir, '../native/win/build/imcodes-speech-win.exe'),
    ];
    return candidates.find((p) => existsSync(p)) ?? null;
  };

  const resolveLinuxSpeechHelperPath = (): string | null => {
    if (!isLinux) return null;
    if (deps.linuxSpeechHelperPath) return deps.linuxSpeechHelperPath;
    if (deps.speechHelperPath && !deps.speechHelperPath.toLowerCase().endsWith('.exe')) {
      return deps.speechHelperPath;
    }
    if (deps.resourcesPath) {
      const packaged = join(deps.resourcesPath, 'imcodes-speech-linux');
      if (existsSync(packaged)) return packaged;
    }
    const moduleDir = dirname(fileURLToPath(import.meta.url));
    const candidates = [
      resolve(moduleDir, '../../native/linux/build/imcodes-speech-linux'),
      resolve(moduleDir, '../native/linux/build/imcodes-speech-linux'),
    ];
    return candidates.find((p) => existsSync(p)) ?? null;
  };

  const resolveMlxHelperPath = (): string | null => {
    if (deps.platform !== 'darwin') return null;
    if ((deps.arch ?? process.arch) !== 'arm64') return null;
    if (deps.mlxHelperPath) return deps.mlxHelperPath;
    if (deps.resourcesPath) {
      const packaged = join(deps.resourcesPath, 'imcodes-speech-mlx');
      if (existsSync(packaged)) return packaged;
    }
    const moduleDir = dirname(fileURLToPath(import.meta.url));
    const candidates = [
      resolve(moduleDir, '../../native/qwen3-asr/.build/release/imcodes-speech-mlx'),
      resolve(moduleDir, '../../native/qwen3-asr/.build/debug/imcodes-speech-mlx'),
      resolve(moduleDir, '../native/qwen3-asr/.build/release/imcodes-speech-mlx'),
      resolve(moduleDir, '../native/qwen3-asr/.build/debug/imcodes-speech-mlx'),
    ];
    return candidates.find((p) => existsSync(p)) ?? null;
  };

  const resolveLocalBackendHelperPath = (): string | null =>
    isWin32 ? resolveWinSpeechHelperPath() : isLinux ? resolveLinuxSpeechHelperPath() : resolveMlxHelperPath();

  const buildOnnxLaunchProviderArgs = (): string[] => {
    if (!isOnnxPlatform) return [];
    if (cachedWinProvider === 'cpu' || requestedProviderPolicy === 'cpu') {
      return ['--provider', 'cpu'];
    }
    const providerArgs = ['--provider', cachedWinProvider];
    if (cachedWinAdapterIndex !== null) {
      providerArgs.push('--device-id', String(cachedWinAdapterIndex));
    }
    return providerArgs;
  };

  const isLocalAsrSupportedSync = (): boolean =>
    isOnnxPlatform ? (cachedWinOnnxSupport ?? false) : (cachedMlxSupport ?? false);

  const variantManifestTotal = (variant: PcAppSpeechVariant): number =>
    downloader.getManifest(variant).files.reduce((sum, f) => sum + f.expectedSize, 0);

  const buildInitialVariantMeta = (): Record<PcAppSpeechVariant, VariantDownloadMeta> => ({
    '0.6b': { state: 'idle', progress: 0, downloadedBytes: 0, totalBytes: 0 },
    '1.7b': { state: 'idle', progress: 0, downloadedBytes: 0, totalBytes: 0 },
  });
  const variantMeta: Record<PcAppSpeechVariant, VariantDownloadMeta> = buildInitialVariantMeta();

  const variantToChoice = (variant: PcAppSpeechVariant): Exclude<PcAppSpeechModelChoice, 'system'> =>
    variant === '0.6b' ? 'qwen3-0.6b' : 'qwen3-1.7b';

  const getVariantStatusSync = (variant: PcAppSpeechVariant) => {
    const totalBytes = variantMeta[variant].totalBytes || variantManifestTotal(variant);
    const modelDir = downloader.getModelDirectory(variant);
    const cachedSupport = isOnnxPlatform ? cachedWinOnnxSupport : cachedMlxSupport;
    if (cachedSupport === false) {
      return {
        state: 'unsupported' as const,
        progress: 0,
        downloadedBytes: 0,
        totalBytes,
        modelDir,
      };
    }
    const meta = variantMeta[variant];
    if (downloadingVariant === variant || meta.state === 'downloading') {
      return {
        state: 'downloading' as const,
        progress: meta.progress,
        downloadedBytes: meta.downloadedBytes,
        totalBytes,
        modelDir,
      };
    }
    if (downloader.isModelReadySync(variant)) {
      return {
        state: 'ready' as const,
        progress: 1,
        downloadedBytes: totalBytes,
        totalBytes,
        modelDir,
      };
    }
    if (meta.state === 'failed') {
      return {
        state: 'failed' as const,
        progress: 0,
        downloadedBytes: 0,
        totalBytes,
        ...(meta.error ? { error: meta.error } : {}),
        modelDir,
      };
    }
    return {
      state: 'idle' as const,
      progress: 0,
      downloadedBytes: 0,
      totalBytes,
      modelDir,
    };
  };

  const getEffectiveSelectedModel = (): PcAppSpeechModelChoice => {
    const cachedSupport = isOnnxPlatform ? cachedWinOnnxSupport : cachedMlxSupport;
    if (cachedSupport === false) return 'system';
    const variant = choiceToSpeechVariant(selectedModel);
    if (!variant) return 'system';
    return downloader.isModelReadySync(variant) ? selectedModel : 'system';
  };

  const computeStatusSync = (): PcAppSpeechModelStatus => {
    const mlxSupported = isDarwin ? (cachedMlxSupport ?? false) : false;
    const localAsrSupported = isLocalAsrSupportedSync();
    const status06 = getVariantStatusSync('0.6b');
    const status17 = getVariantStatusSync('1.7b');
    const models = {
      'qwen3-0.6b': status06,
      'qwen3-1.7b': status17,
    };
    const downloadingModel = downloadingVariant ? variantToChoice(downloadingVariant) : null;
    const effectiveSelected = getEffectiveSelectedModel();
    const activeBackend: PcAppSpeechModelChoice = localAsrSupported ? effectiveSelected : 'system';
    const winMeta = isOnnxPlatform
      ? {
          localAsrSupported,
          executionProvider: activeBackend === 'system' ? ('system' as const) : cachedWinProvider,
          probedExecutionProvider: localAsrSupported ? cachedWinProvider : null,
          gpuName: cachedWinGpuName,
          vramMb: cachedWinVramMb,
          ...(isWin32
            ? {
                lowVramWarning:
                  selectedModel === 'qwen3-1.7b' &&
                  cachedWinVramMb !== null &&
                  cachedWinVramMb < WIN32_GPU_MIN_VRAM_MB,
              }
            : {}),
        }
      : {
          localAsrSupported,
          executionProvider: activeBackend === 'system' ? ('system' as const) : ('mlx' as const),
          probedExecutionProvider: mlxSupported ? ('mlx' as const) : null,
        };

    if (downloadingVariant) {
      const dlStatus = downloadingVariant === '0.6b' ? status06 : status17;
      return {
        selectedModel: effectiveSelected,
        activeBackend,
        state: 'downloading',
        progress: dlStatus.progress,
        downloadedBytes: dlStatus.downloadedBytes,
        totalBytes: dlStatus.totalBytes,
        mlxSupported,
        ...winMeta,
        modelDir: dlStatus.modelDir,
        downloadingModel,
        models,
      };
    }

    const cachedSupport = isOnnxPlatform ? cachedWinOnnxSupport : cachedMlxSupport;
    if (cachedSupport === false && (selectedModel !== 'system' || lastStatusVariant !== null)) {
      const refVariant = choiceToSpeechVariant(selectedModel) ?? lastStatusVariant ?? '0.6b';
      const refStatus = refVariant === '0.6b' ? status06 : status17;
      return {
        selectedModel: 'system',
        activeBackend: 'system',
        state: 'unsupported',
        progress: 0,
        downloadedBytes: 0,
        totalBytes: refStatus.totalBytes,
        mlxSupported: false,
        ...winMeta,
        modelDir: refStatus.modelDir,
        downloadingModel: null,
        models,
      };
    }

    if (lastStatusVariant) {
      const lastStatus = lastStatusVariant === '0.6b' ? status06 : status17;
      if (lastStatus.state === 'failed') {
        return {
          selectedModel: effectiveSelected,
          activeBackend,
          state: 'failed',
          progress: 0,
          downloadedBytes: 0,
          totalBytes: lastStatus.totalBytes,
          mlxSupported,
          ...winMeta,
          ...(lastStatus.error ? { error: lastStatus.error } : {}),
          modelDir: lastStatus.modelDir,
          downloadingModel: null,
          models,
        };
      }
    }

    const activeVariant = choiceToSpeechVariant(effectiveSelected);
    if (activeVariant) {
      const activeStatus = activeVariant === '0.6b' ? status06 : status17;
      return {
        selectedModel: effectiveSelected,
        activeBackend,
        state: localAsrSupported ? activeStatus.state : 'unsupported',
        progress: localAsrSupported ? activeStatus.progress : 0,
        downloadedBytes: localAsrSupported ? activeStatus.downloadedBytes : 0,
        totalBytes: activeStatus.totalBytes,
        mlxSupported,
        ...winMeta,
        modelDir: activeStatus.modelDir,
        downloadingModel: null,
        models,
      };
    }

    return {
      selectedModel: 'system',
      activeBackend: 'system',
      state: 'idle',
      progress: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      mlxSupported,
      ...winMeta,
      downloadingModel: null,
      models,
    };
  };

  const notifyStatusChanged = (force = false) => {
    const status = computeStatusSync();
    const clampedProgress = Number.isFinite(status.progress) ? Math.max(0, Math.min(1, status.progress)) : 0;
    const bucket = status.state === 'downloading' ? Math.floor(clampedProgress * 100000) : -1;
    const now = Date.now();
    const currentSupport = status.localAsrSupported ?? status.mlxSupported;
    const sameContext =
      status.state === lastProgressNotifiedState
      && downloadingVariant === lastProgressNotifiedDownloading
      && currentSupport === lastProgressNotifiedMlx;
    if (
      !force
      && sameContext
      && (bucket === lastProgressNotifiedBucket
        || (status.state === 'downloading' && now - lastProgressNotifiedAt < 200))
    ) {
      return;
    }
    lastProgressNotifiedState = status.state;
    lastProgressNotifiedBucket = bucket;
    lastProgressNotifiedDownloading = downloadingVariant;
    lastProgressNotifiedMlx = currentSupport;
    lastProgressNotifiedAt = now;
    deps.onSpeechModelStatusChanged?.(status);
    emitRemoteProviderInfoChanged();
  };

  const downloader = new PcAppSpeechModelDownloader({
    modelsBaseDir: deps.speechModelsDir ?? join(deps.userDataDir, 'speech-models'),
    platform: deps.platform,
    manifests: deps.manifests ?? getSpeechModelManifests(deps.platform),
    explicitMirrors: deps.mirrorOrigins,
    customMirrors: deps.customMirrors,
    locale: deps.locale,
    timeZone: deps.timeZone,
    fetchFn: deps.fetchModel,
    onProgress: (ev) => {
      const manifestTotal = variantManifestTotal(ev.variant);
      if (ev.state === 'downloading') {
        downloadingVariant = ev.variant;
      } else if (downloadingVariant === ev.variant) {
        downloadingVariant = null;
      }
      variantMeta[ev.variant] = {
        state: ev.state,
        progress: ev.progress,
        downloadedBytes: ev.downloadedBytes,
        totalBytes: ev.totalBytes || manifestTotal,
        ...(ev.error ? { error: ev.error } : {}),
      };
      notifyStatusChanged(ev.state !== 'downloading');
    },
  });

  if (selectedModel !== 'system') {
    const initVariant = choiceToSpeechVariant(selectedModel);
    if (initVariant && !downloader.isModelReadySync(initVariant)) {
      selectedModel = 'system';
    }
  }

  const checkMlxSupported = async (): Promise<boolean> => {
    if (isOnnxPlatform) {
      if (localBackendPermanentlyUnavailable || cachedWinOnnxSupport === false) {
        cachedWinOnnxSupport = false;
        return false;
      }
      if (cachedWinOnnxSupport !== null) return cachedWinOnnxSupport;
      const onnxBin = resolveLocalBackendHelperPath();
      if (!onnxBin) {
        cachedWinOnnxSupport = false;
        cachedWinGpuName = null;
        cachedWinVramMb = null;
        cachedWinProvider = 'cpu';
        return false;
      }
      try {
        const raw = deps.runHelperSync
          ? deps.runHelperSync(onnxBin, ['probe'])
          : await (deps.runHelperAsync ?? defaultRunHelperAsync)(onnxBin, ['probe']);
        if (localBackendPermanentlyUnavailable || cachedWinOnnxSupport === false) {
          cachedWinOnnxSupport = false;
          return false;
        }
        const parsed = JSON.parse(raw.trim()) as {
          ok?: unknown;
          gpuName?: unknown;
          vramMb?: unknown;
          adapterIndex?: unknown;
          provider?: unknown;
          cudaEligible?: unknown;
          localAsrSupported?: unknown;
        };
        const vram = typeof parsed.vramMb === 'number' && Number.isFinite(parsed.vramMb)
          ? Math.max(0, Math.round(parsed.vramMb))
          : 0;
        const probeGpuName = typeof parsed.gpuName === 'string' && parsed.gpuName.trim() ? parsed.gpuName.trim() : null;
        const probeAdapterIndex =
          typeof parsed.adapterIndex === 'number' && Number.isInteger(parsed.adapterIndex) && parsed.adapterIndex >= 0
            ? parsed.adapterIndex
            : null;
        let probeProvider: 'cpu' | 'directml' | 'cuda';
        if (isLinux) {
          if (deps.linuxProvider === 'cpu') {
            probeProvider = 'cpu';
          } else {
            probeProvider = parsed.provider === 'cuda' || (deps.linuxProvider === 'cuda' && parsed.cudaEligible === true)
              ? 'cuda'
              : 'cpu';
          }
        } else {
          // Enforce benchmark policy: DirectML ONLY when dedicated VRAM >= 4096 MB; < 4 GB uses CPU.
          if (deps.winProvider === 'cpu') {
            probeProvider = 'cpu';
          } else if (deps.winProvider === 'directml') {
            probeProvider = vram >= WIN32_GPU_MIN_VRAM_MB ? 'directml' : 'cpu';
          } else {
            probeProvider = vram >= WIN32_GPU_MIN_VRAM_MB && parsed.provider === 'directml'
              ? 'directml'
              : 'cpu';
          }
        }
        if (localBackendPermanentlyUnavailable || cachedWinOnnxSupport === false) {
          cachedWinOnnxSupport = false;
          return false;
        }
        cachedWinGpuName = probeGpuName;
        cachedWinVramMb = vram;
        cachedWinProvider = probeProvider;
        cachedWinAdapterIndex = probeProvider === 'cpu' ? null : probeAdapterIndex;
        cachedWinOnnxSupport = parsed.ok === true && parsed.localAsrSupported === true;
      } catch (err) {
        logInvocationError('local speech probe', err);
        if (!localBackendPermanentlyUnavailable && cachedWinOnnxSupport !== false) {
          cachedWinGpuName = null;
          cachedWinVramMb = 0;
          cachedWinProvider = 'cpu';
          cachedWinAdapterIndex = null;
        }
        cachedWinOnnxSupport = false;
      }
      return cachedWinOnnxSupport;
    }

    if (deps.platform !== 'darwin' || (deps.arch ?? process.arch) !== 'arm64') {
      cachedMlxSupport = false;
      return false;
    }
    if (cachedMlxSupport !== null) return cachedMlxSupport;
    if (deps.isMlxSupported !== undefined) {
      try {
        cachedMlxSupport = Boolean(
          typeof deps.isMlxSupported === 'function'
            ? await deps.isMlxSupported()
            : deps.isMlxSupported,
        );
      } catch {
        cachedMlxSupport = false;
      }
      return cachedMlxSupport;
    }
    const mlxBin = resolveMlxHelperPath();
    if (!mlxBin) {
      cachedMlxSupport = false;
      return false;
    }
    try {
      const raw = deps.runHelperSync
        ? deps.runHelperSync(mlxBin, ['probe'])
        : await (deps.runHelperAsync ?? defaultRunHelperAsync)(mlxBin, ['probe']);
      const parsed = JSON.parse(raw.trim()) as { mlxSupported?: unknown };
      cachedMlxSupport = parsed.mlxSupported === true;
    } catch {
      cachedMlxSupport = false;
    }
    return cachedMlxSupport;
  };

  const startBackgroundDownload = (choice: Exclude<PcAppSpeechModelChoice, 'system'>): void => {
    const variant = choiceToSpeechVariant(choice);
    if (!variant) return;
    const totalBytes = variantManifestTotal(variant);
    downloadingVariant = variant;
    targetModelAfterDownload = choice;
    lastStatusVariant = variant;
    variantMeta[variant] = {
      state: 'downloading',
      progress: 0,
      downloadedBytes: 0,
      totalBytes,
    };
    notifyStatusChanged(true);
    void downloader.ensureDownloaded(variant).then((ok) => {
      if (downloadingVariant === variant) {
        downloadingVariant = null;
      }
      if (!ok) {
        if (targetModelAfterDownload === choice) {
          targetModelAfterDownload = null;
        }
        notifyStatusChanged(true);
        return;
      }
      variantMeta[variant] = {
        state: 'ready',
        progress: 1,
        downloadedBytes: totalBytes,
        totalBytes,
      };
      if (targetModelAfterDownload === choice) {
        targetModelAfterDownload = null;
        selectedModel = choice;
        modelStore.save(choice);
        void ensureResidentMlxWorker(variant, { skipVerify: true });
      }
      notifyStatusChanged(true);
    });
  };

  const triggerDownloadIfSelected = async (): Promise<void> => {
    const candidate = targetModelAfterDownload ?? pendingStartupModel ?? (selectedModel !== 'system' ? selectedModel : null);
    pendingStartupModel = null;
    if (!candidate) return;
    const variant = choiceToSpeechVariant(candidate);
    if (!variant) return;
    lastStatusVariant = variant;
    const supported = await checkMlxSupported();
    if (!supported) {
      selectedModel = 'system';
      notifyStatusChanged(true);
      return;
    }
    if (downloader.isModelReadySync(variant)) {
      const valid = await downloader.verifyModelFilesOnDisk(variant);
      if (valid) {
        const totalBytes = variantManifestTotal(variant);
        variantMeta[variant] = {
          state: 'ready',
          progress: 1,
          downloadedBytes: totalBytes,
          totalBytes,
        };
        selectedModel = candidate;
        notifyStatusChanged(true);
        void ensureResidentMlxWorker(variant, { skipVerify: true });
        return;
      }
    }
    startBackgroundDownload(candidate);
  };

  const isTrustedSender = (event: PcAppIpcInvokeEventLike): boolean => {
    if (!deps.isMainWebContents(event.sender)) return false;
    if (!deps.getCurrentTrustedOrigin()) return false;
    return isTrustedTopLevelFrameEvent({
      sender: event.sender,
      senderFrame: event.senderFrame,
      activeOrigin: deps.getActiveOrigin(),
      trustedOrigins: deps.getTrustedOrigins(),
      senderUrl: deps.getSenderUrl(),
    });
  };

  const assertTrustedSender = (event: PcAppIpcInvokeEventLike): void => {
    if (!isTrustedSender(event)) {
      throw new Error('Untrusted origin');
    }
  };

  const resolveSpeechHelperPath = (): string | null => {
    if (isWin32) {
      return resolveWinSpeechHelperPath();
    }
    if (isLinux) {
      return resolveLinuxSpeechHelperPath();
    }
    if (!isDarwin) return null;
    if (deps.speechHelperPath) return deps.speechHelperPath;
    if (deps.resourcesPath) {
      const packaged = join(deps.resourcesPath, 'imcodes-speech');
      if (existsSync(packaged)) return packaged;
    }
    if (cachedDevHelperPath && existsSync(cachedDevHelperPath)) {
      return cachedDevHelperPath;
    }
    const devOut = join(deps.userDataDir, 'bin', 'imcodes-speech');
    if (existsSync(devOut)) {
      cachedDevHelperPath = devOut;
      return devOut;
    }
    const built = (deps.buildDevHelper ?? defaultBuildDevHelper)(devOut);
    if (built) {
      cachedDevHelperPath = built;
    }
    return built;
  };

  const runHelper = async (args: string[]): Promise<{
    mic?: string;
    speech?: string;
    speechAvailable?: boolean;
  } | null> => {
    const bin = resolveSpeechHelperPath();
    if (!bin) return null;
    try {
      const raw = deps.runHelperSync
        ? deps.runHelperSync(bin, args)
        : await (deps.runHelperAsync ?? defaultRunHelperAsync)(bin, args);
      const parsed = JSON.parse(raw.trim()) as {
        mic?: string;
        speech?: string;
        speechAvailable?: boolean;
      };
      return parsed;
    } catch (err) {
      logInvocationError(`helper ${args[0] ?? 'run'}`, err);
      return null;
    }
  };

  const getPermissions = async (): Promise<PcAppVoicePermissions> => {
    if (isOnnxPlatform) {
      const onnxBin = resolveLocalBackendHelperPath();
      if (!onnxBin) {
        return {
          mic: 'unknown',
          speech: 'unavailable',
          platform: deps.platform,
          nativeSpeechAvailable: false,
        };
      }
      return {
        mic: 'granted',
        speech: 'granted',
        platform: deps.platform,
        nativeSpeechAvailable: true,
      };
    }
    if (deps.platform !== 'darwin') {
      return {
        mic: 'unknown',
        speech: 'unavailable',
        platform: deps.platform,
        nativeSpeechAvailable: false,
      };
    }
    const sysMic = mapHelperStatus(deps.getMediaAccessStatus?.('microphone') ?? 'unknown');
    const helper = await runHelper(['status']);
    const helperMic = helper?.mic ? mapHelperStatus(helper.mic) : 'unknown';
    const mic: PcAppMediaAccessStatus = sysMic !== 'unknown' ? sysMic : helperMic;
    const speech = helper?.speech ? mapHelperStatus(helper.speech) : 'unavailable';
    return {
      mic,
      speech,
      platform: deps.platform,
      nativeSpeechAvailable: Boolean(resolveSpeechHelperPath()) && (helper?.speechAvailable ?? true),
    };
  };

  const requestPermissions = async (): Promise<PcAppVoicePermissions> => {
    if (deps.platform !== 'darwin') {
      return getPermissions();
    }
    let sysMic = mapHelperStatus(deps.getMediaAccessStatus?.('microphone') ?? 'unknown');
    if (sysMic === 'not-determined' && deps.askForMediaAccess) {
      try {
        const granted = await deps.askForMediaAccess('microphone');
        sysMic = granted ? 'granted' : mapHelperStatus(deps.getMediaAccessStatus?.('microphone') ?? 'denied');
      } catch {
        sysMic = 'denied';
      }
    }
    const helper = await runHelper(['request']);
    const mic: PcAppMediaAccessStatus = sysMic !== 'unknown'
      ? sysMic
      : mapHelperStatus(helper?.mic ?? 'unknown');
    const speech = helper?.speech ? mapHelperStatus(helper.speech) : 'unavailable';
    return {
      mic,
      speech,
      platform: deps.platform,
      nativeSpeechAvailable: Boolean(resolveSpeechHelperPath()) && (helper?.speechAvailable ?? true),
    };
  };

  const ensureMediaAccessOnWebPermissionRequest = async (): Promise<boolean> => {
    if (deps.platform !== 'darwin') return true;
    const current = mapHelperStatus(deps.getMediaAccessStatus?.('microphone') ?? 'unknown');
    if (current === 'granted') return true;
    if (current === 'denied' || current === 'restricted') return false;
    if (!deps.askForMediaAccess) return false;
    try {
      return await deps.askForMediaAccess('microphone');
    } catch {
      return false;
    }
  };

  const notifyVoiceEvent = (payload: PcAppVoiceEvent): void => {
    try {
      deps.onVoiceEvent?.(payload);
    } catch {
      // Never allow HUD or external voice-event listeners to break voice IPC.
    }
  };

  const logVoiceEvent = (
    payload: PcAppVoiceEvent,
    state: { loggedFirstLevel: boolean; loggedFirstResult: boolean },
  ): void => {
    if (payload.type === 'loading') {
      appendVoiceLog(`helper model loading variant=${payload.variant ?? '-'}`);
    } else if (payload.type === 'ready') {
      appendVoiceLog(`helper model ready variant=${payload.variant ?? '-'}`);
    } else if (payload.type === 'level' && !state.loggedFirstLevel && payload.value > 0.01) {
      state.loggedFirstLevel = true;
      appendVoiceLog(`first level value=${payload.value.toFixed(4)}`);
    } else if (payload.type === 'result') {
      const trimmed = payload.text.trim();
      if (!state.loggedFirstResult && trimmed) {
        state.loggedFirstResult = true;
        appendVoiceLog(
          `first result isFinal=${payload.isFinal} len=${trimmed.length} text=${JSON.stringify(trimmed.slice(0, 80))}`,
        );
      }
      if (payload.isFinal) {
        appendVoiceLog(`final result len=${trimmed.length} text=${JSON.stringify(trimmed.slice(0, 80))}`);
      }
    } else if (payload.type === 'error') {
      appendVoiceLog(`helper error code=${payload.code} target=${payload.target ?? '-'} message=${payload.message ?? '-'}`);
    }
  };

  const resolveUtteranceWaiters = (utt: ActiveWorkerUtterance): void => {
    const waiters = utt.waitersForEnd.splice(0, utt.waitersForEnd.length);
    for (const resolveWaiter of waiters) {
      resolveWaiter();
    }
  };

  const readDarwinValue = deps.readDarwinSysctlValue ?? readDarwinScutilValue;
  const readEnvComputerName = deps.getEnvComputerName ?? (() => process.env.COMPUTERNAME);
  const readOsHostname = deps.getOsHostname ?? osHostname;
  const resolveWindowsDeviceName = (): string | undefined =>
    pickFirstValidPcAppDeviceName(readEnvComputerName(), readOsHostname());

  const getSyncDeviceName = (): string | undefined => {
    if (deviceNameResolved) return resolvedDeviceName;
    if (deps.resolveDeviceName || deps.resolveDeviceIdentity) return undefined;
    return isWin32 ? resolveWindowsDeviceName() : normalizePcAppDeviceName(readOsHostname());
  };

  const getSyncHostname = (): string | undefined => {
    if (deviceNameResolved) return resolvedHostname;
    if (deps.resolveDeviceName || deps.resolveHostname || deps.resolveDeviceIdentity) return undefined;
    return normalizePcAppDeviceName(readOsHostname());
  };

  const getLocalServerIdSync = (): string | undefined => {
    try {
      const candidate = deps.getLocalBoundServerId?.();
      return isValidRemoteVoiceId(candidate) ? candidate : undefined;
    } catch {
      return undefined;
    }
  };

  const computeRemoteProviderInfoSync = (): PcAppRemoteVoiceProviderInfo | null => {
    if (selectedModel !== 'qwen3-0.6b' && selectedModel !== 'qwen3-1.7b') {
      return null;
    }
    const variant = choiceToSpeechVariant(selectedModel);
    const modelLabel = formatRemoteVoiceModelLabel(selectedModel);
    const backendSupported = isOnnxPlatform ? cachedWinOnnxSupport === true : cachedMlxSupport === true;
    const ready = Boolean(
      (isDarwin || isOnnxPlatform)
      && variant
      && modelLabel
      && backendSupported
      && !serveUnsupported
      && shouldUseResidentMlxWorker()
      && downloader.isModelReadySync(variant)
      && resolveLocalBackendHelperPath(),
    );
    if (!ready || !modelLabel) {
      return null;
    }
    const busy = Boolean(activeRemoteSession || activeWorkerUtterance || activeChild);
    const deviceName = getSyncDeviceName();
    const hostname = getSyncHostname();
    const localServerId = getLocalServerIdSync();
    return {
      deviceId: voiceDeviceId,
      ...(deviceName ? { deviceName } : {}),
      ...(hostname ? { hostname } : {}),
      ...(localServerId ? { localServerId } : {}),
      model: selectedModel,
      modelLabel,
      ready: true,
      busy,
    };
  };

  const emitRemoteEvent = (event: PcAppRemoteVoiceEvent): void => {
    for (const cb of [...remoteSubscribers]) {
      try {
        cb(event);
      } catch {
        // Isolate remote subscribers.
      }
    }
    if (event.type === 'provider.info' && !remoteBridgeActivated) return;
    if (!deps.getCurrentTrustedOrigin()) return;
    deps.sendToRenderer(PC_APP_VOICE_CHANNELS.remoteEvent, event);
  };

  const ensureDeviceNameResolved = async (): Promise<string | undefined> => {
    if (deviceNameResolved) return resolvedDeviceName;
    if (deviceNamePromise) return deviceNamePromise;
    const prevDeviceNameSync = getSyncDeviceName();
    const prevHostnameSync = getSyncHostname();
    deviceNamePromise = (async () => {
      let nextDeviceName: string | undefined;
      let nextHostname: string | undefined;
      if (deps.resolveDeviceIdentity) {
        try {
          const identity = await deps.resolveDeviceIdentity();
          nextDeviceName = normalizePcAppDeviceName(identity?.deviceName);
          nextHostname = normalizePcAppDeviceName(identity?.hostname);
        } catch {
          nextDeviceName = undefined;
          nextHostname = undefined;
        }
      } else {
        if (deps.resolveDeviceName) {
          try {
            nextDeviceName = normalizePcAppDeviceName(await deps.resolveDeviceName());
          } catch {
            nextDeviceName = undefined;
          }
        } else if (isDarwin) {
          nextDeviceName =
            normalizePcAppDeviceName(await readDarwinValue('ComputerName'))
            ?? normalizePcAppDeviceName(await readDarwinValue('LocalHostName'))
            ?? normalizePcAppDeviceName(readOsHostname());
        } else if (isWin32) {
          nextDeviceName = resolveWindowsDeviceName();
        } else {
          nextDeviceName = normalizePcAppDeviceName(readOsHostname());
        }

        if (deps.resolveHostname) {
          try {
            nextHostname = normalizePcAppDeviceName(await deps.resolveHostname());
          } catch {
            nextHostname = undefined;
          }
        } else if (!deps.resolveDeviceName) {
          nextHostname = normalizePcAppDeviceName(readOsHostname());
        }
      }
      resolvedDeviceName = nextDeviceName;
      resolvedHostname = nextHostname;
      deviceNameResolved = true;
      return resolvedDeviceName;
    })().finally(() => {
      deviceNamePromise = null;
      if (!controllerDisposed && (prevDeviceNameSync !== resolvedDeviceName || prevHostnameSync !== resolvedHostname)) {
        emitRemoteProviderInfoChanged();
      }
    });
    return deviceNamePromise;
  };

  const emitRemoteProviderInfoChanged = (): void => {
    const info = computeRemoteProviderInfoSync();
    if (info !== null && !deviceNameResolved && !deviceNamePromise) {
      void ensureDeviceNameResolved();
    }
    const signature = JSON.stringify(info);
    if (signature === lastRemoteInfoSignature) return;
    lastRemoteInfoSignature = signature;
    emitRemoteEvent({ type: 'provider.info', info });
  };

  const getRemoteProviderInfo = async (): Promise<PcAppRemoteVoiceProviderInfo | null> => {
    await Promise.all([checkMlxSupported(), ensureDeviceNameResolved()]);
    return computeRemoteProviderInfoSync();
  };

  const markBackendUnavailable = (reasonCode: string): void => {
    serveUnsupported = true;
    if ((reasonCode === 'onnxruntime_unavailable' || reasonCode === 'sherpa_onnx_unavailable') && isOnnxPlatform) {
      localBackendPermanentlyUnavailable = true;
      cachedWinOnnxSupport = false;
    }
    notifyStatusChanged(true);
  };

  const subscribeRemoteEvents = (listener: (event: PcAppRemoteVoiceEvent) => void): (() => void) => {
    if (typeof listener !== 'function') return () => {};
    remoteSubscribers.add(listener);
    return () => {
      remoteSubscribers.delete(listener);
    };
  };

  const emitWorkerUtteranceEvent = (utt: ActiveWorkerUtterance | null, payload: PcAppVoiceEvent): void => {
    if (!utt) return;
    if (utt.source === 'remote') {
      // Never log remote audio, session details, or recognized transcripts to voice.log.
      if (payload.type === 'error') {
        appendVoiceLog(`remote helper error code=${payload.code}`);
      }
      utt.onEvent?.(payload);
      return;
    }
    logVoiceEvent(payload, utt);
    if (utt.source !== 'global') {
      notifyVoiceEvent(payload);
    }
    if (utt.onEvent) {
      utt.onEvent(payload);
      return;
    }
    if (!deps.getCurrentTrustedOrigin()) return;
    deps.sendToRenderer(PC_APP_VOICE_CHANNELS.event, payload);
  };

  const resolveAbortedEndWait = (worker: ResidentMlxWorker, drained: boolean): void => {
    const wait = worker.abortedEndWait;
    if (!wait) return;
    worker.abortedEndWait = null;
    clearTimeout(wait.timer);
    wait.resolve(drained);
  };

  const shutdownMlxWorker = (target?: ResidentMlxWorker | null): void => {
    const worker = target ?? mlxWorker;
    if (!worker) return;
    if (mlxWorker === worker) {
      mlxWorker = null;
    }
    if (workerSpawnInFlight && !target) {
      workerSpawnInFlight = null;
    }
    worker.awaitingAbortedEnd = false;
    resolveAbortedEndWait(worker, false);
    if (worker.state === 'stopping') return;
    worker.state = 'stopping';

    if (worker.utterance) {
      const utt = worker.utterance;
      worker.utterance = null;
      if (activeWorkerUtterance === utt) {
        activeWorkerUtterance = null;
      }
      emitWorkerUtteranceEvent(utt, { type: 'end' });
      resolveUtteranceWaiters(utt);
      emitRemoteProviderInfoChanged();
    }

    appendVoiceLog(`mlx serve shutdown variant=${worker.variant}`);
    if (worker.proc.stdin && !safeWriteChildStdin(worker.proc.stdin, `${JSON.stringify({ cmd: 'shutdown' })}\n`, { end: true })) {
      try {
        worker.proc.kill('SIGTERM');
      } catch {
        // Already exited.
      }
    }

    if (worker.killTimer !== null) {
      clearTimeout(worker.killTimer);
    }
    worker.killTimer = setTimeout(() => {
      worker.killTimer = null;
      try {
        worker.proc.kill('SIGTERM');
      } catch {
        // Already exited.
      }
    }, 1_500);
    if (typeof worker.killTimer.unref === 'function') {
      worker.killTimer.unref();
    }
  };

  const ensureResidentMlxWorker = async (
    variant: PcAppSpeechVariant,
    opts?: { skipVerify?: boolean },
  ): Promise<ResidentMlxWorker | null> => {
    if (controllerDisposed || !shouldUseResidentMlxWorker()) return null;
    if (mlxWorker && mlxWorker.variant === variant && mlxWorker.state !== 'stopping') {
      return mlxWorker;
    }
    if (mlxWorker && mlxWorker.variant !== variant) {
      shutdownMlxWorker(mlxWorker);
    }
    if (workerSpawnInFlight && workerSpawnInFlight.variant === variant) {
      return workerSpawnInFlight.promise;
    }

    const spawnPromise = (async (): Promise<ResidentMlxWorker | null> => {
      if (controllerDisposed || !shouldUseResidentMlxWorker()) return null;
      if (!(await checkMlxSupported())) return null;
      const mlxBin = resolveLocalBackendHelperPath();
      if (!mlxBin || !downloader.isModelReadySync(variant)) return null;

      if (!opts?.skipVerify) {
        const verified = await downloader.verifyModelFilesOnDisk(variant);
        if (!verified) {
          void triggerDownloadIfSelected();
          return null;
        }
      }

      if (controllerDisposed || !shouldUseResidentMlxWorker()) return null;
      if (choiceToSpeechVariant(selectedModel) !== variant) return null;
      if (mlxWorker && mlxWorker.variant === variant && mlxWorker.state !== 'stopping') {
        return mlxWorker;
      }
      if (mlxWorker) {
        shutdownMlxWorker(mlxWorker);
      }

      const modelDir = downloader.getModelDirectory(variant);
      const args = ['serve', '--model-dir', modelDir, '--variant', variant, ...buildOnnxLaunchProviderArgs()];
      appendVoiceLog(`mlx serve spawn variant=${variant} bin=${mlxBin} args=${JSON.stringify(args)}`);
      const proc = (deps.spawnHelper ?? ((p, a) => spawn(p, a, { stdio: ['pipe', 'pipe', 'pipe'] })))(mlxBin, args);
      guardChildStdin(proc.stdin);
      const worker: ResidentMlxWorker = {
        proc,
        variant,
        modelDir,
        state: 'starting',
        stdoutBuffer: '',
        stderrBuffer: '',
        utterance: null,
        abortedEndWait: null,
        killTimer: null,
      };
      mlxWorker = worker;

      let wasStoppingBeforeExit = false;

      const handleMlxStderrText = (text: string) => {
        if (text.trim()) {
          appendVoiceLog(`mlx serve stderr: ${text.trim()}`);
        }
        worker.stderrBuffer += text;
        if (worker.stderrBuffer.length > 512) {
          worker.stderrBuffer = worker.stderrBuffer.slice(-512);
        }
      };

      const handleMlxStdoutText = (text: string) => {
        worker.stdoutBuffer += text;
        let idx = worker.stdoutBuffer.indexOf('\n');
        while (idx !== -1) {
          const line = worker.stdoutBuffer.slice(0, idx).trim();
          worker.stdoutBuffer = worker.stdoutBuffer.slice(idx + 1);
          idx = worker.stdoutBuffer.indexOf('\n');
          if (!line) continue;
          let parsed: PcAppVoiceEvent;
          try {
            parsed = JSON.parse(line) as PcAppVoiceEvent;
          } catch {
            continue;
          }
          if (!parsed || typeof parsed.type !== 'string') continue;

          if (parsed.type === 'loading') {
            if (worker.state !== 'stopping') {
              worker.state = 'loading';
            }
            if (worker.utterance) {
              if (activeRemoteSession?.utt === worker.utterance) {
                refreshRemoteIdleTimer(worker.utterance);
              }
              emitWorkerUtteranceEvent(worker.utterance, parsed);
            } else {
              appendVoiceLog(`mlx serve prewarm loading variant=${parsed.variant ?? worker.variant}`);
            }
            continue;
          }

          if (parsed.type === 'ready') {
            if (worker.state !== 'stopping') {
              worker.state = 'ready';
            }
            const readyProvider = (parsed as { provider?: unknown }).provider;
            if (
              isOnnxPlatform
              && (readyProvider === 'cpu' || readyProvider === 'directml' || readyProvider === 'cuda')
              && readyProvider !== cachedWinProvider
            ) {
              cachedWinProvider = readyProvider;
              if (readyProvider === 'cpu') {
                cachedWinAdapterIndex = null;
              }
              notifyStatusChanged(true);
            }
            if (worker.utterance && activeRemoteSession?.utt === worker.utterance) {
              refreshRemoteIdleTimer(worker.utterance);
            }
            appendVoiceLog(`mlx serve ready variant=${parsed.variant ?? worker.variant}`);
            emitRemoteProviderInfoChanged();
            continue;
          }

          if (worker.awaitingAbortedEnd) {
            if (parsed.type === 'end') {
              worker.awaitingAbortedEnd = false;
              resolveAbortedEndWait(worker, true);
              continue;
            }
            if (parsed.type === 'error') {
              if (
                (parsed.code === 'unknown_command' && worker.state !== 'ready')
                || parsed.code === 'onnxruntime_unavailable'
                || parsed.code === 'sherpa_onnx_unavailable'
              ) {
                markBackendUnavailable(parsed.code);
              }
              appendVoiceLog(`mlx serve aborted background error code=${parsed.code} message=${parsed.message ?? '-'}`);
            }
            // Drop every queued pre-abort utterance frame (partial, result, level, start) until `end` confirms boundary.
            continue;
          }

          if (parsed.type === 'error') {
            if (
              (parsed.code === 'unknown_command' && worker.state !== 'ready')
              || parsed.code === 'onnxruntime_unavailable'
              || parsed.code === 'sherpa_onnx_unavailable'
            ) {
              markBackendUnavailable(parsed.code);
            }
            if (worker.utterance) {
              emitWorkerUtteranceEvent(worker.utterance, parsed);
            } else {
              appendVoiceLog(`mlx serve background error code=${parsed.code} message=${parsed.message ?? '-'}`);
            }
            continue;
          }

          if (parsed.type === 'end') {
            const utt = worker.utterance;
            if (utt) {
              worker.utterance = null;
              if (activeWorkerUtterance === utt) {
                activeWorkerUtterance = null;
              }
              emitWorkerUtteranceEvent(utt, parsed);
              resolveUtteranceWaiters(utt);
              emitRemoteProviderInfoChanged();
            }
            continue;
          }

          if (
            worker.utterance
            && activeRemoteSession?.utt === worker.utterance
            && (parsed.type === 'start' || parsed.type === 'result')
          ) {
            refreshRemoteIdleTimer(worker.utterance);
          }
          emitWorkerUtteranceEvent(worker.utterance, parsed);
        }
      };

      worker.monitor = attachChildProcessMonitor(proc, {
        onStderrText: handleMlxStderrText,
        onStdoutText: handleMlxStdoutText,
        onStdoutFlush: (tail) => {
          if (tail || worker.stdoutBuffer) {
            handleMlxStdoutText(`${tail}\n`);
          }
        },
        onExitObserved: (code, signal) => {
          appendVoiceLog(`mlx serve exit variant=${worker.variant} code=${formatSpeechHelperExitCode(code, null, deps.platform)} signal=${signal ?? 'null'}`);
          if (worker.killTimer !== null) {
            clearTimeout(worker.killTimer);
            worker.killTimer = null;
          }
          if (mlxWorker === worker) {
            mlxWorker = null;
          }
          wasStoppingBeforeExit = worker.state === 'stopping';
          worker.state = 'stopping';
          worker.awaitingAbortedEnd = false;
          resolveAbortedEndWait(worker, false);
          if (worker.utterance) {
            worker.utterance.drainingExit = true;
            if (activeWorkerUtterance === worker.utterance && activeStopTimer !== null) {
              clearTimeout(activeStopTimer);
              activeStopTimer = null;
            }
          }
        },
        onErrorObserved: (err) => {
          appendVoiceLog(`mlx serve spawn_error variant=${worker.variant}: ${err.message}`);
          if (worker.killTimer !== null) {
            clearTimeout(worker.killTimer);
            worker.killTimer = null;
          }
          if (mlxWorker === worker) {
            mlxWorker = null;
          }
          wasStoppingBeforeExit = worker.state === 'stopping';
          worker.state = 'stopping';
          worker.awaitingAbortedEnd = false;
          resolveAbortedEndWait(worker, false);
          if (worker.utterance) {
            worker.utterance.drainingExit = true;
            if (activeWorkerUtterance === worker.utterance && activeStopTimer !== null) {
              clearTimeout(activeStopTimer);
              activeStopTimer = null;
            }
          }
        },
        onFinalize: (info) => {
          worker.monitorFinalized = true;
          const utt = worker.utterance;
          if (utt) {
            worker.utterance = null;
            if (activeWorkerUtterance === utt) {
              activeWorkerUtterance = null;
            }
            const failure = resolveChildMonitorFailureEvent(
              info,
              worker.stderrBuffer.trim(),
              !wasStoppingBeforeExit,
              deps.platform,
            );
            if (failure) {
              emitWorkerUtteranceEvent(utt, failure);
            }
            emitWorkerUtteranceEvent(utt, { type: 'end' });
            resolveUtteranceWaiters(utt);
            emitRemoteProviderInfoChanged();
          }
        },
      });

      return worker;
    })();

    workerSpawnInFlight = { variant, promise: spawnPromise };
    try {
      return await spawnPromise;
    } finally {
      if (workerSpawnInFlight?.promise === spawnPromise) {
        workerSpawnInFlight = null;
      }
    }
  };

  const clearRemoteStopTimer = (): void => {
    if (remoteStopTimer !== null) {
      clearTimeout(remoteStopTimer);
      remoteStopTimer = null;
    }
  };

  const clearRemoteIdleTimer = (): void => {
    if (remoteIdleTimer !== null) {
      clearTimeout(remoteIdleTimer);
      remoteIdleTimer = null;
    }
  };

  const isolateWorker = (worker: ResidentMlxWorker): void => {
    worker.awaitingAbortedEnd = false;
    resolveAbortedEndWait(worker, false);
    shutdownMlxWorker(worker);
    if (isOnnxPlatform) {
      try {
        worker.proc.kill('SIGTERM');
      } catch { /* ignore */ }
    }
  };

  const isResidentWorkerUsable = (candidate: ResidentMlxWorker | null): candidate is ResidentMlxWorker =>
    Boolean(candidate && candidate === mlxWorker && candidate.state !== 'stopping' && !serveUnsupported);

  const detachAndAbortWorker = (
    worker: ResidentMlxWorker | null,
    utt: ActiveWorkerUtterance,
    options?: { shutdownIfNotReady?: boolean; writeAbort?: boolean },
  ): void => {
    if (!worker) return;
    worker.utterance = null;
    if (utt.stopRequested || (options?.shutdownIfNotReady && (worker.state === 'starting' || worker.state === 'loading'))) {
      // Isolate & shut down any worker whose in-flight final decode is aborted or timed out
      // (both macOS MLX and Windows Sherpa) so delayed result/end frames never hit a new utterance.
      isolateWorker(worker);
      return;
    }
    if (options?.writeAbort !== false) {
      worker.awaitingAbortedEnd = true;
      if (!worker.abortedEndWait) {
        let resolveWait!: (drained: boolean) => void;
        const promise = new Promise<boolean>((resolve) => {
          resolveWait = resolve;
        });
        const timer = setTimeout(() => {
          isolateWorker(worker);
        }, ABORT_END_DRAIN_TIMEOUT_MS);
        if (typeof timer.unref === 'function') {
          timer.unref();
        }
        worker.abortedEndWait = { promise, resolve: resolveWait, timer };
      }
      if (worker.proc.stdin && !safeWriteChildStdin(worker.proc.stdin, `${JSON.stringify({ cmd: 'abort' })}\n`)) {
        isolateWorker(worker);
      }
    }
  };

  const waitForCleanResidentWorker = async (
    initialWorker: ResidentMlxWorker | null,
    variant: PcAppSpeechVariant,
    isCancelled: () => boolean,
    registerCancelWakeup?: (wake: () => void) => void,
  ): Promise<ResidentMlxWorker | null> => {
    let worker = initialWorker;
    if (!worker || serveUnsupported) return null;
    if (worker.awaitingAbortedEnd && worker.abortedEndWait) {
      const drained = await new Promise<boolean>((resolve) => {
        let settled = false;
        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          resolve(ok);
        };
        registerCancelWakeup?.(() => finish(false));
        void worker!.abortedEndWait!.promise.then(finish);
      });
      if (isCancelled()) return null;
      if (!drained || worker.awaitingAbortedEnd || !isResidentWorkerUsable(worker)) {
        isolateWorker(worker);
        worker = await ensureResidentMlxWorker(variant, { skipVerify: true });
        if (isCancelled()) return null;
      }
    } else if (worker.awaitingAbortedEnd || !isResidentWorkerUsable(worker)) {
      isolateWorker(worker);
      worker = await ensureResidentMlxWorker(variant, { skipVerify: true });
      if (isCancelled()) return null;
    }
    return isResidentWorkerUsable(worker) ? worker : null;
  };

  const cleanupRemoteSession = (
    utt: ActiveWorkerUtterance,
    options: {
      sendWorkerAbort: boolean;
      shutdownIfNotReady?: boolean;
      errorCode?: string;
      emitEnd: boolean;
    },
  ): void => {
    const sessionId = utt.sessionId ?? '';
    clearRemoteStopTimer();
    clearRemoteIdleTimer();
    if (activeRemoteSession?.utt === utt) {
      activeRemoteSession = null;
    }
    if (activeWorkerUtterance === utt) {
      activeWorkerUtterance = null;
    }
    const worker = mlxWorker && mlxWorker.utterance === utt ? mlxWorker : null;
    detachAndAbortWorker(worker, utt, {
      shutdownIfNotReady: options.shutdownIfNotReady,
      writeAbort: options.sendWorkerAbort,
    });
    resolveUtteranceWaiters(utt);
    emitRemoteProviderInfoChanged();
    if (options.errorCode && sessionId) {
      emitRemoteEvent({
        type: 'voice.session.error',
        sessionId,
        code: options.errorCode,
      });
    }
    if (options.emitEnd && sessionId && !utt.remoteEnded) {
      utt.remoteEnded = true;
      emitRemoteEvent({
        type: 'voice.session.end',
        sessionId,
      });
    }
  };

  const refreshRemoteIdleTimer = (utt: ActiveWorkerUtterance): void => {
    clearRemoteIdleTimer();
    if (controllerDisposed || activeRemoteSession?.utt !== utt) return;
    const timer = setTimeout(() => {
      if (remoteIdleTimer !== timer) return;
      remoteIdleTimer = null;
      if (controllerDisposed || activeRemoteSession?.utt !== utt) return;
      appendVoiceLog('mlx serve remote session idle timeout');
      cleanupRemoteSession(utt, {
        sendWorkerAbort: true,
        shutdownIfNotReady: true,
        errorCode: 'session_timeout',
        emitEnd: true,
      });
    }, remoteSessionIdleTimeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    remoteIdleTimer = timer;
  };

  const cancelPendingRemoteStarts = (targetSessionId: string): boolean => {
    if (targetSessionId === '*') {
      let cancelledAny = false;
      for (const pending of pendingRemoteStarts.values()) {
        cancelledAny = true;
        pending.aborted = true;
        const wake = pending.wakeOnCancel;
        pending.wakeOnCancel = undefined;
        wake?.();
      }
      return cancelledAny;
    }
    if (!isValidRemoteVoiceId(targetSessionId)) {
      return false;
    }
    const pending = pendingRemoteStarts.get(targetSessionId);
    if (!pending) return false;
    pending.aborted = true;
    const wake = pending.wakeOnCancel;
    pending.wakeOnCancel = undefined;
    wake?.();
    return true;
  };

  const abortRemoteSessionForLocalPriority = (): void => {
    cancelPendingRemoteStarts('*');
    const active = activeRemoteSession;
    if (!active) return;
    cleanupRemoteSession(active.utt, {
      sendWorkerAbort: true,
      shutdownIfNotReady: true,
      errorCode: 'provider_busy',
      emitEnd: false,
    });
  };

  const stopListening = async (options?: {
    abort?: boolean;
    source?: 'in-app' | 'global';
    exceptStartSeq?: number;
  }): Promise<void> => {
    const matchesSource = (activeSource: 'in-app' | 'global' | undefined): boolean =>
      !options?.source || (activeSource ?? 'in-app') === options.source;

    if (
      pendingStartRequest
      && pendingStartRequest.seq !== options?.exceptStartSeq
      && matchesSource(pendingStartRequest.source)
      && (options?.abort || !pendingStartRequest.finalizeOnly)
    ) {
      pendingStartRequest.aborted = true;
      pendingStartRequest.wakeOnCancel?.();
      pendingStartRequest.wakeOnCancel = undefined;
      if (!pendingStartRequest.endNotified) {
        pendingStartRequest.endNotified = true;
        if (pendingStartRequest.source === 'global') {
          pendingStartRequest.onEvent?.({ type: 'end' });
        } else {
          notifyVoiceEvent({ type: 'end' });
        }
      }
    }

    if (activeWorkerUtterance && activeWorkerUtterance.source !== 'remote') {
      if (!matchesSource(activeWorkerUtterance.source)) {
        return;
      }
      if (activeStopTimer !== null) {
        clearTimeout(activeStopTimer);
        activeStopTimer = null;
      }
      const utt = activeWorkerUtterance;
      const worker =
        utt.ownerWorker
        ?? (mlxWorker && mlxWorker.utterance === utt ? mlxWorker : null);
      if (options?.abort) {
        activeWorkerUtterance = null;
        if (worker?.state === 'stopping') {
          worker.utterance = null;
          worker.monitor?.abort();
        } else {
          detachAndAbortWorker(worker, utt);
        }
        resolveUtteranceWaiters(utt);
        emitWorkerUtteranceEvent(utt, { type: 'end' });
        emitRemoteProviderInfoChanged();
        return;
      }

      if (!worker || worker.monitorFinalized || (worker.state === 'stopping' && !utt.drainingExit)) {
        activeWorkerUtterance = null;
        if (worker && worker.utterance === utt) worker.utterance = null;
        resolveUtteranceWaiters(utt);
        emitWorkerUtteranceEvent(utt, { type: 'end' });
        emitRemoteProviderInfoChanged();
        return;
      }

      utt.stopRequested = true;
      if (!utt.drainingExit) {
        if (worker.proc.stdin && !safeWriteChildStdin(worker.proc.stdin, `${JSON.stringify({ cmd: 'stop' })}\n`)) {
          activeWorkerUtterance = null;
          if (worker.utterance === utt) worker.utterance = null;
          resolveUtteranceWaiters(utt);
          shutdownMlxWorker(worker);
          emitRemoteProviderInfoChanged();
          return;
        }
      }

      await new Promise<void>((resolveStop) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          if (activeStopTimer !== null) {
            clearTimeout(activeStopTimer);
            activeStopTimer = null;
          }
          resolveStop();
        };
        utt.waitersForEnd.push(done);
        if (!utt.drainingExit && !worker.monitor?.hasExited()) {
          activeStopTimer = setTimeout(() => {
            if (utt.drainingExit || worker.monitor?.hasExited()) {
              return;
            }
            if (activeWorkerUtterance === utt) {
              activeWorkerUtterance = null;
            }
            if (worker.utterance === utt) {
              detachAndAbortWorker(worker, utt);
            }
            emitWorkerUtteranceEvent(utt, { type: 'end' });
            resolveUtteranceWaiters(utt);
            emitRemoteProviderInfoChanged();
            done();
          }, QWEN_LOCAL_FINALIZE_TIMEOUT_MS);
        }
      });
      return;
    }

    const child = activeChild;
    const isMlxChild = activeChildIsMlx;
    const childSource = activeChildSource;
    const childOnEvent = activeChildOnEvent;
    const childMonitor = activeChildMonitor;
    if (!child || !matchesSource(activeChildSource)) return;
    if (activeStopTimer !== null) {
      clearTimeout(activeStopTimer);
      activeStopTimer = null;
    }
    if (options?.abort) {
      if (childMonitor) {
        childMonitor.abort();
      } else {
        activeChild = null;
        activeChildIsMlx = false;
        activeChildSource = undefined;
        activeChildOnEvent = undefined;
        activeChildMonitor = null;
        if (childSource === 'global') {
          childOnEvent?.({ type: 'end' });
        } else {
          notifyVoiceEvent({ type: 'end' });
        }
        emitRemoteProviderInfoChanged();
      }
      try {
        child.kill('SIGTERM');
      } catch { /* already exited */ }
      return;
    }
    if (child.stdin && !safeWriteChildStdin(child.stdin, 'stop\n', { end: true })) {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
    }
    const stopTimeoutMs = isMlxChild ? QWEN_LOCAL_FINALIZE_TIMEOUT_MS : SYSTEM_SPEECH_STOP_TIMEOUT_MS;
    await new Promise<void>((resolveStop) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        if (activeStopTimer !== null) {
          clearTimeout(activeStopTimer);
          activeStopTimer = null;
        }
        resolveStop();
      };
      if (childMonitor) {
        childMonitor.addFinalizeWaiter(done);
      } else {
        child.once('exit', done);
      }
      if (!childMonitor?.hasExited()) {
        activeStopTimer = setTimeout(() => {
          if (childMonitor?.hasExited()) {
            return;
          }
          if (childMonitor) {
            childMonitor.finalizeTimeout();
          } else if (activeChild === child) {
            activeChild = null;
            activeChildIsMlx = false;
            activeChildSource = undefined;
            activeChildOnEvent = undefined;
            activeChildMonitor = null;
            if (childSource === 'global') {
              childOnEvent?.({ type: 'end' });
            } else {
              notifyVoiceEvent({ type: 'end' });
            }
            emitRemoteProviderInfoChanged();
          }
          try { child.kill('SIGTERM'); } catch { /* ignore */ }
          done();
        }, stopTimeoutMs);
      }
    });
  };

  const startListening = async (options?: {
    locale?: string;
    initialPcmBase64?: string;
    finalizeOnly?: boolean;
    hotwords?: string[];
    fallbackReason?: string;
    source?: 'in-app' | 'global';
    rendererEpoch?: number;
    onEvent?: (event: PcAppVoiceEvent) => void;
  }): Promise<{ ok: boolean; error?: string; target?: 'mic' | 'speech' }> => {
    const fallbackReasonLog = sanitizeVoiceFallbackReason(options?.fallbackReason);
    const fallbackReasonSuffix = fallbackReasonLog ? ` fallbackReason=${fallbackReasonLog}` : '';
    const isGlobalSource = options?.source === 'global';
    if (options?.rendererEpoch !== undefined && options.rendererEpoch !== rendererEpoch) {
      return { ok: false, error: 'cancelled' };
    }
    if (!isDarwin && !isOnnxPlatform) {
      return { ok: false, error: 'unsupported_platform' };
    }
    const finalizeOnly = options?.finalizeOnly === true;
    const pcmLimitBytes = finalizeOnly ? PC_LOCAL_MAX_FINALIZE_PCM_BYTES : PC_LOCAL_MAX_PREFILL_PCM_BYTES;
    let decodedPcmBuffer: Buffer = Buffer.alloc(0);
    if (typeof options?.initialPcmBase64 === 'string' && options.initialPcmBase64.trim()) {
      const parsed = decodeBase64PcmBuffer(options.initialPcmBase64, pcmLimitBytes);
      if (!parsed) {
        return { ok: false, error: 'invalid_pcm' };
      }
      decodedPcmBuffer = parsed;
    }
    if (finalizeOnly && decodedPcmBuffer.length === 0) {
      return { ok: false, error: 'empty_pcm' };
    }
    const prefillChunks = decodedPcmBuffer.length > 0 && (selectedModel !== 'system' || finalizeOnly)
      ? splitPcmBufferIntoBase64Chunks(decodedPcmBuffer)
      : [];
    let perms: PcAppVoicePermissions | null = null;
    const myStartReq: PendingStartRequest = {
      seq: ++startRequestSeq,
      source: options?.source,
      rendererEpoch: options?.rendererEpoch,
      finalizeOnly,
      aborted: false,
      onEvent: options?.onEvent,
    };
    if (pendingStartRequest && (!options?.source || (pendingStartRequest.source ?? 'in-app') === options.source)) {
      pendingStartRequest.aborted = true;
      pendingStartRequest.wakeOnCancel?.();
      pendingStartRequest.wakeOnCancel = undefined;
      if (!pendingStartRequest.endNotified) {
        pendingStartRequest.endNotified = true;
        if (pendingStartRequest.source === 'global') {
          pendingStartRequest.onEvent?.({ type: 'end' });
        } else {
          notifyVoiceEvent({ type: 'end' });
        }
      }
    }
    pendingStartRequest = myStartReq;
    const isCancelledBeforeDispatch = (): boolean =>
      controllerDisposed
      || myStartReq.aborted
      || pendingStartRequest !== myStartReq
      || (myStartReq.rendererEpoch !== undefined && myStartReq.rendererEpoch !== rendererEpoch);
    const clearPendingStartIfCurrent = () => {
      if (pendingStartRequest === myStartReq) {
        pendingStartRequest = null;
      }
    };

    const variant = choiceToSpeechVariant(selectedModel);
    let skippedDarwinSpeechPermission = false;
    let mlxSupported = false;

    if (!finalizeOnly) {
      const sysMicPre = deps.platform === 'darwin'
        ? mapHelperStatus(deps.getMediaAccessStatus?.('microphone') ?? 'unknown')
        : 'unknown';
      mlxSupported = variant ? await checkMlxSupported() : false;
      if (isCancelledBeforeDispatch()) {
        clearPendingStartIfCurrent();
        return { ok: false, error: 'cancelled' };
      }
      if (
        deps.platform === 'darwin'
        && sysMicPre === 'granted'
        && variant
        && mlxSupported
        && downloader.isModelReadySync(variant)
      ) {
        // Avoid spawning `imcodes-speech request` (Apple Speech TCC check) on the local MLX hot path.
        skippedDarwinSpeechPermission = true;
        perms = {
          mic: 'granted',
          speech: 'unknown',
          platform: deps.platform,
          nativeSpeechAvailable: Boolean(resolveSpeechHelperPath()),
        };
      } else {
        perms = await requestPermissions();
        if (isCancelledBeforeDispatch()) {
          clearPendingStartIfCurrent();
          return { ok: false, error: 'cancelled' };
        }
        if (perms.mic !== 'granted') {
          clearPendingStartIfCurrent();
          if (isOnnxPlatform) {
            return { ok: false, error: 'speech_helper_unavailable' };
          }
          appendVoiceLog(`startListening denied target=mic selectedModel=${selectedModel} device=${selectedInputDevice}`);
          return { ok: false, error: 'permission_denied', target: 'mic' };
        }
      }
    } else {
      mlxSupported = variant ? await checkMlxSupported() : false;
      if (isCancelledBeforeDispatch()) {
        clearPendingStartIfCurrent();
        return { ok: false, error: 'cancelled' };
      }
    }

    if (activeRemoteSession) {
      abortRemoteSessionForLocalPriority();
    }

    let bin: string | null = null;
    let args: string[];
    let isMlxHelper = false;
    let systemFinalizePcmBuffer: Buffer | null = null;
    let tempPrefillPcmPath: string | null = null;
    const cleanupTempPrefill = () => {
      if (!tempPrefillPcmPath) return;
      const p = tempPrefillPcmPath;
      tempPrefillPcmPath = null;
      try {
        rmSync(p, { force: true });
      } catch {
        // Best-effort temp file cleanup.
      }
    };

    if (variant && mlxSupported && downloader.isModelReadySync(variant)) {
      const mlxBin = resolveLocalBackendHelperPath();
      if (mlxBin && shouldUseResidentMlxWorker()) {
        const alreadyReady = Boolean(mlxWorker && mlxWorker.variant === variant && mlxWorker.state === 'ready');
        if (!alreadyReady) {
          if (isGlobalSource) {
            options?.onEvent?.({ type: 'loading', variant });
          } else {
            notifyVoiceEvent({ type: 'loading', variant });
          }
        }
        let worker = await ensureResidentMlxWorker(variant, { skipVerify: alreadyReady });
        if (isCancelledBeforeDispatch()) {
          clearPendingStartIfCurrent();
          return { ok: false, error: 'cancelled' };
        }
        if (worker && worker.state !== 'stopping' && !serveUnsupported) {
          await stopListening({ abort: true, exceptStartSeq: myStartReq.seq });
          worker = await waitForCleanResidentWorker(
            worker,
            variant,
            isCancelledBeforeDispatch,
            (wake) => {
              myStartReq.wakeOnCancel = wake;
            },
          );
          myStartReq.wakeOnCancel = undefined;
          if (isCancelledBeforeDispatch()) {
            clearPendingStartIfCurrent();
            return { ok: false, error: 'cancelled' };
          }
        }
        if (worker && worker.state !== 'stopping' && !serveUnsupported) {
          if (worker.state !== 'ready') {
            if (isGlobalSource) {
              options?.onEvent?.({ type: 'loading', variant });
            } else {
              notifyVoiceEvent({ type: 'loading', variant });
            }
          }
          const utterance: ActiveWorkerUtterance = {
            source: options?.source,
            ownerWorker: worker,
            onEvent: options?.onEvent,
            loggedFirstLevel: false,
            loggedFirstResult: false,
            waitersForEnd: [],
          };
          worker.utterance = utterance;
          activeWorkerUtterance = utterance;
          emitRemoteProviderInfoChanged();
          clearPendingStartIfCurrent();
          try {
            const hotwordsTerms = normalizePcAppVoiceHotwordsTerms(options?.hotwords);
            if (finalizeOnly) {
              const startPcmCmd: { cmd: 'start_pcm'; locale?: string; hotwords?: string[] } = { cmd: 'start_pcm' };
              if (typeof options?.locale === 'string' && options.locale.trim()) {
                startPcmCmd.locale = options.locale.trim();
              }
              if (hotwordsTerms) {
                startPcmCmd.hotwords = hotwordsTerms;
              }
              appendVoiceLog(`mlx serve finalizeOnly variant=${variant} chunks=${prefillChunks.length}${fallbackReasonSuffix}`);
              utterance.stopRequested = true;
              if (worker.proc.stdin) {
                if (!safeWriteChildStdin(worker.proc.stdin, `${JSON.stringify(startPcmCmd)}\n`)) {
                  throw new Error('worker_write_failed');
                }
                for (const chunk of prefillChunks) {
                  if (!safeWriteChildStdin(worker.proc.stdin, `${JSON.stringify({ cmd: 'pcm', data: chunk })}\n`)) {
                    throw new Error('worker_write_failed');
                  }
                }
                if (!safeWriteChildStdin(worker.proc.stdin, `${JSON.stringify({ cmd: 'stop' })}\n`)) {
                  throw new Error('worker_write_failed');
                }
              }
              return { ok: true };
            }
            const startCmd: { cmd: 'start'; locale?: string; device?: string; hotwords?: string[] } = { cmd: 'start' };
            if (typeof options?.locale === 'string' && options.locale.trim()) {
              startCmd.locale = options.locale.trim();
            }
            if (hotwordsTerms) {
              startCmd.hotwords = hotwordsTerms;
            }
            if (selectedInputDevice !== 'auto') {
              startCmd.device = selectedInputDevice;
            }
            appendVoiceLog(`mlx serve start variant=${variant} device=${selectedInputDevice} prefillChunks=${prefillChunks.length}${fallbackReasonSuffix}`);
            if (worker.proc.stdin) {
              if (prefillChunks.length > 0) {
                if (!safeWriteChildStdin(worker.proc.stdin, `${JSON.stringify({ cmd: 'prefill_reset' })}\n`)) {
                  throw new Error('worker_write_failed');
                }
                for (const chunk of prefillChunks) {
                  if (!safeWriteChildStdin(worker.proc.stdin, `${JSON.stringify({ cmd: 'prefill_pcm', data: chunk })}\n`)) {
                    throw new Error('worker_write_failed');
                  }
                }
              }
              if (!safeWriteChildStdin(worker.proc.stdin, `${JSON.stringify(startCmd)}\n`)) {
                throw new Error('worker_write_failed');
              }
            }
            return { ok: true };
          } catch {
            worker.utterance = null;
            if (activeWorkerUtterance === utterance) {
              activeWorkerUtterance = null;
            }
            emitRemoteProviderInfoChanged();
            shutdownMlxWorker(worker);
          }
        }
      }
      if (finalizeOnly) {
        clearPendingStartIfCurrent();
        if (!isGlobalSource) notifyVoiceEvent({ type: 'end' });
        return { ok: false, error: 'speech_helper_unavailable' };
      }

      if (mlxBin) {
        if (isGlobalSource) {
          options?.onEvent?.({ type: 'loading', variant });
        } else {
          notifyVoiceEvent({ type: 'loading', variant });
        }
      }
      const verified = mlxBin ? await downloader.verifyModelFilesOnDisk(variant) : false;
      if (isCancelledBeforeDispatch()) {
        clearPendingStartIfCurrent();
        return { ok: false, error: 'cancelled' };
      }
      if (mlxBin && verified) {
        bin = mlxBin;
        isMlxHelper = true;
        args = ['listen', '--model-dir', downloader.getModelDirectory(variant), '--variant', variant, ...buildOnnxLaunchProviderArgs()];
        if (typeof options?.locale === 'string' && options.locale.trim()) {
          args.push('--locale', options.locale.trim());
        }
        if (isOnnxPlatform) {
          const hotwordsTerms = normalizePcAppVoiceHotwordsTerms(options?.hotwords);
          const hotwordsArg = hotwordsTerms
            ? (hotwordsTerms.some((t) => /[,\r\n]/.test(t))
                ? JSON.stringify(hotwordsTerms)
                : normalizePcAppVoiceHotwordsContext(hotwordsTerms))
            : undefined;
          if (hotwordsArg) {
            args.push('--hotwords', hotwordsArg);
          }
        }
        if (selectedInputDevice !== 'auto') {
          args.push('--device', selectedInputDevice);
        }
      } else {
        if (!verified) {
          void triggerDownloadIfSelected();
        }
        bin = null;
        args = [];
      }
    } else {
      if (variant) {
        void triggerDownloadIfSelected();
      }
      if (finalizeOnly && (variant || isOnnxPlatform)) {
        clearPendingStartIfCurrent();
        if (!isGlobalSource) notifyVoiceEvent({ type: 'end' });
        return { ok: false, error: variant ? 'speech_model_downloading' : 'speech_model_required' };
      }
      args = [];
    }

    if (!bin) {
      if (isOnnxPlatform) {
        clearPendingStartIfCurrent();
        if (!isGlobalSource) notifyVoiceEvent({ type: 'end' });
        const errCode = variant ? 'speech_model_downloading' : 'speech_model_required';
        appendVoiceLog(`startListening ${deps.platform} unavailable reason=${errCode} selectedModel=${selectedModel}`);
        return { ok: false, error: errCode };
      }
      if (finalizeOnly) {
        const speechStatus = perms?.speech ?? (await getPermissions()).speech;
        if (isCancelledBeforeDispatch()) {
          clearPendingStartIfCurrent();
          return { ok: false, error: 'cancelled' };
        }
        if (speechStatus !== 'granted') {
          clearPendingStartIfCurrent();
          if (!isGlobalSource) notifyVoiceEvent({ type: 'end' });
          appendVoiceLog(`startListening finalizeOnly denied target=speech selectedModel=${selectedModel}`);
          return { ok: false, error: 'permission_denied', target: 'speech' };
        }
        bin = resolveSpeechHelperPath();
        if (!bin) {
          clearPendingStartIfCurrent();
          if (!isGlobalSource) notifyVoiceEvent({ type: 'end' });
          appendVoiceLog(`startListening finalizeOnly speech_helper_unavailable selectedModel=${selectedModel}`);
          return { ok: false, error: 'speech_helper_unavailable' };
        }
        systemFinalizePcmBuffer = decodedPcmBuffer.length > 0 ? decodedPcmBuffer : null;
        if (!systemFinalizePcmBuffer || systemFinalizePcmBuffer.length === 0) {
          clearPendingStartIfCurrent();
          if (!isGlobalSource) notifyVoiceEvent({ type: 'end' });
          return { ok: false, error: 'empty_pcm' };
        }
        args = ['transcribe-pcm'];
        if (typeof options?.locale === 'string' && options.locale.trim()) {
          args.push('--locale', options.locale.trim());
        }
      } else {
        if (skippedDarwinSpeechPermission) {
          perms = await requestPermissions();
          if (isCancelledBeforeDispatch()) {
            clearPendingStartIfCurrent();
            return { ok: false, error: 'cancelled' };
          }
          if (perms.mic !== 'granted') {
            clearPendingStartIfCurrent();
            if (!isGlobalSource) notifyVoiceEvent({ type: 'end' });
            appendVoiceLog(`startListening denied target=mic selectedModel=${selectedModel} device=${selectedInputDevice}`);
            return { ok: false, error: 'permission_denied', target: 'mic' };
          }
        }
        if (!perms || perms.speech !== 'granted') {
          clearPendingStartIfCurrent();
          if (!isGlobalSource) notifyVoiceEvent({ type: 'end' });
          appendVoiceLog(`startListening denied target=speech selectedModel=${selectedModel} device=${selectedInputDevice}`);
          return { ok: false, error: 'permission_denied', target: 'speech' };
        }
        bin = resolveSpeechHelperPath();
        if (!bin) {
          clearPendingStartIfCurrent();
          if (!isGlobalSource) notifyVoiceEvent({ type: 'end' });
          appendVoiceLog(`startListening speech_helper_unavailable selectedModel=${selectedModel} device=${selectedInputDevice}`);
          return { ok: false, error: 'speech_helper_unavailable' };
        }
        args = ['listen'];
        if (typeof options?.locale === 'string' && options.locale.trim()) {
          args.push('--locale', options.locale.trim());
        }
        if (selectedInputDevice !== 'auto') {
          args.push('--device', selectedInputDevice);
        }
        if (decodedPcmBuffer.length > 0) {
          const candidatePath = join(osTmpdir(), `imcodes-speech-prefill-${process.pid}-${randomUUID()}.pcm`);
          try {
            writeFileSync(candidatePath, decodedPcmBuffer, { mode: 0o600 });
            tempPrefillPcmPath = candidatePath;
            args.push('--prefill-pcm-file', candidatePath);
          } catch (err) {
            try { rmSync(candidatePath, { force: true }); } catch { /* ignore */ }
            clearPendingStartIfCurrent();
            if (!isGlobalSource) notifyVoiceEvent({ type: 'end' });
            const msg = err instanceof Error ? err.message : String(err ?? 'write failed');
            appendVoiceLog(`startListening prefill_write_failed selectedModel=${selectedModel} error=${msg}`);
            return { ok: false, error: 'prefill_write_failed' };
          }
        }
      }
    }

    await stopListening({ abort: true, exceptStartSeq: myStartReq.seq });
    if (isCancelledBeforeDispatch()) {
      cleanupTempPrefill();
      clearPendingStartIfCurrent();
      return { ok: false, error: 'cancelled' };
    }
    clearPendingStartIfCurrent();
    if (isMlxHelper && variant) {
      if (isGlobalSource) {
        options?.onEvent?.({ type: 'loading', variant });
      } else {
        notifyVoiceEvent({ type: 'loading', variant });
      }
    }

    appendVoiceLog(`startListening model=${selectedModel} device=${selectedInputDevice} bin=${bin} args=${JSON.stringify(args)}${fallbackReasonSuffix}`);
    let child: ChildProcess;
    try {
      child = (deps.spawnHelper ?? ((p, a) => spawn(p, a, { stdio: ['pipe', 'pipe', 'pipe'] })))(bin, args);
      guardChildStdin(child.stdin);
    } catch (err) {
      cleanupTempPrefill();
      throw err;
    }
    if (systemFinalizePcmBuffer) {
      safeWriteChildStdin(child.stdin, systemFinalizePcmBuffer, { end: true });
    }
    activeChild = child;
    activeChildIsMlx = isMlxHelper;
    activeChildSource = options?.source;
    activeChildOnEvent = options?.onEvent;
    emitRemoteProviderInfoChanged();

    let stdoutBuffer = '';
    let stderrBuffer = '';
    let loggedFirstLevel = false;
    let loggedFirstResult = false;
    let childSessionClosed = false;
    let endEmitted = false;
    const emitSafe = (payload: PcAppVoiceEvent) => {
      if (childSessionClosed) return;
      if (payload.type === 'end') {
        if (endEmitted) return;
        endEmitted = true;
      }
      if (payload.type === 'loading') {
        appendVoiceLog(`helper model loading variant=${payload.variant ?? '-'}`);
      } else if (payload.type === 'level' && !loggedFirstLevel && payload.value > 0.01) {
        loggedFirstLevel = true;
        appendVoiceLog(`first level value=${payload.value.toFixed(4)}`);
      } else if (payload.type === 'result') {
        const trimmed = payload.text.trim();
        if (!loggedFirstResult && trimmed) {
          loggedFirstResult = true;
          appendVoiceLog(
            `first result isFinal=${payload.isFinal} len=${trimmed.length} text=${JSON.stringify(sliceUnicodeSafe(trimmed, 80))}`,
          );
        }
        if (payload.isFinal) {
          appendVoiceLog(`final result len=${trimmed.length} text=${JSON.stringify(sliceUnicodeSafe(trimmed, 80))}`);
        }
      } else if (payload.type === 'error') {
        appendVoiceLog(`helper error code=${payload.code} target=${payload.target ?? '-'} message=${payload.message ?? '-'}`);
        if (payload.code === 'onnxruntime_unavailable' || payload.code === 'sherpa_onnx_unavailable') {
          markBackendUnavailable(payload.code);
        }
      }
      if (!isGlobalSource) {
        notifyVoiceEvent(payload);
      }
      if (options?.onEvent) {
        options.onEvent(payload);
        return;
      }
      if (!deps.getCurrentTrustedOrigin()) return;
      deps.sendToRenderer(PC_APP_VOICE_CHANNELS.event, payload);
    };

    const appendHelperStderrText = (text: string) => {
      if (text.trim()) {
        appendVoiceLog(`helper stderr: ${text.trim()}`);
      }
      stderrBuffer += text;
      if (stderrBuffer.length > 512) {
        stderrBuffer = stderrBuffer.slice(-512);
      }
    };

    const processHelperStdoutText = (text: string) => {
      stdoutBuffer += text;
      let idx = stdoutBuffer.indexOf('\n');
      while (idx !== -1) {
        const line = stdoutBuffer.slice(0, idx).trim();
        stdoutBuffer = stdoutBuffer.slice(idx + 1);
        idx = stdoutBuffer.indexOf('\n');
        if (!line) continue;
        try {
          const parsed = JSON.parse(line) as PcAppVoiceEvent;
          if (parsed && typeof parsed.type === 'string') {
            emitSafe(parsed);
          }
        } catch {
          // Ignore malformed stdout fragment
        }
      }
    };

    const monitor = attachChildProcessMonitor(child, {
      onStderrText: appendHelperStderrText,
      onStdoutText: processHelperStdoutText,
      onStdoutFlush: (tail) => {
        if (tail || stdoutBuffer) {
          processHelperStdoutText(`${tail}\n`);
        }
      },
      onExitObserved: (code, signal) => {
        appendVoiceLog(`helper exit code=${formatSpeechHelperExitCode(code, null, deps.platform)} signal=${signal ?? 'null'}`);
        if (activeChild === child && activeStopTimer !== null) {
          clearTimeout(activeStopTimer);
          activeStopTimer = null;
        }
      },
      onErrorObserved: (err) => {
        appendVoiceLog(`helper spawn_error: ${err.message}`);
        if (activeChild === child && activeStopTimer !== null) {
          clearTimeout(activeStopTimer);
          activeStopTimer = null;
        }
      },
      onFinalize: (info) => {
        cleanupTempPrefill();
        if (activeChild === child) {
          activeChild = null;
          activeChildIsMlx = false;
          activeChildSource = undefined;
          activeChildOnEvent = undefined;
          activeChildMonitor = null;
          emitRemoteProviderInfoChanged();
        }
        const failure = resolveChildMonitorFailureEvent(info, stderrBuffer.trim(), true, deps.platform);
        if (failure) {
          emitSafe(failure);
          emitSafe({ type: 'end' });
        } else if (info.reason === 'completed') {
          emitSafe({ type: 'end' });
        } else if (!endEmitted) {
          endEmitted = true;
          if (isGlobalSource) {
            options?.onEvent?.({ type: 'end' });
          } else {
            notifyVoiceEvent({ type: 'end' });
          }
        }
        childSessionClosed = true;
      },
    });
    activeChildMonitor = monitor;

    return { ok: true };
  };

  const openPrivacySettings = async (target: unknown): Promise<boolean> => {
    const url = resolvePrivacySettingsUrl(deps.platform, target);
    if (!url || !deps.openSystemUrl) return false;
    await deps.openSystemUrl(url);
    return true;
  };

  const getSpeechModel = (): PcAppSpeechModelChoice => getEffectiveSelectedModel();

  const getSpeechModelStatus = async (): Promise<PcAppSpeechModelStatus> => {
    const prevSupport = isOnnxPlatform ? cachedWinOnnxSupport : cachedMlxSupport;
    const prevProvider = cachedWinProvider;
    const prevVram = cachedWinVramMb;
    await checkMlxSupported();
    const nextSupport = isOnnxPlatform ? cachedWinOnnxSupport : cachedMlxSupport;
    if (prevSupport !== nextSupport || prevProvider !== cachedWinProvider || prevVram !== cachedWinVramMb) {
      notifyStatusChanged(true);
    }
    return computeStatusSync();
  };

  const setSpeechModel = async (rawModel: unknown): Promise<PcAppSpeechModelStatus> => {
    if (!isValidSpeechModelChoice(rawModel)) {
      throw new Error(`Invalid speech model: ${String(rawModel)}`);
    }

    if (rawModel === 'system') {
      downloader.cancelActive();
      if (downloadingVariant) {
        const prevDl = downloadingVariant;
        downloadingVariant = null;
        if (variantMeta[prevDl].state === 'downloading') {
          variantMeta[prevDl] = { state: 'idle', progress: 0, downloadedBytes: 0, totalBytes: 0 };
        }
      }
      targetModelAfterDownload = null;
      pendingStartupModel = null;
      lastStatusVariant = null;
      selectedModel = 'system';
      modelStore.save('system');
      shutdownMlxWorker();
      notifyStatusChanged(true);
      return computeStatusSync();
    }

    const variant = choiceToSpeechVariant(rawModel)!;
    pendingStartupModel = null;
    lastStatusVariant = variant;
    const supported = await checkMlxSupported();
    if (!supported) {
      downloader.cancelActive();
      downloadingVariant = null;
      targetModelAfterDownload = null;
      selectedModel = 'system';
      shutdownMlxWorker();
      notifyStatusChanged(true);
      return computeStatusSync();
    }

    if (downloader.isModelReadySync(variant)) {
      const valid = await downloader.verifyModelFilesOnDisk(variant);
      if (valid) {
        downloader.cancelActive();
        downloadingVariant = null;
        targetModelAfterDownload = null;
        const totalBytes = variantManifestTotal(variant);
        variantMeta[variant] = {
          state: 'ready',
          progress: 1,
          downloadedBytes: totalBytes,
          totalBytes,
        };
        selectedModel = rawModel;
        modelStore.save(rawModel);
        if (mlxWorker && mlxWorker.variant !== variant) {
          shutdownMlxWorker(mlxWorker);
        }
        void ensureResidentMlxWorker(variant, { skipVerify: true });
        notifyStatusChanged(true);
        return computeStatusSync();
      }
    }

    // Not downloaded yet: keep selectedModel on current active ready model (e.g. 'system')
    // and start background download; promote once verified on disk.
    if (downloadingVariant === variant) {
      targetModelAfterDownload = rawModel;
      notifyStatusChanged(true);
      return computeStatusSync();
    }
    startBackgroundDownload(rawModel);
    return computeStatusSync();
  };

  const getInputDevices = async (): Promise<PcAppInputDevice[]> => {
    if (!isDarwin && !isOnnxPlatform) {
      return [];
    }
    const bin = resolveSpeechHelperPath();
    if (!bin) return [...cachedInputDevices];
    try {
      const raw = deps.runHelperSync
        ? deps.runHelperSync(bin, ['devices'])
        : await (deps.runHelperAsync ?? defaultRunHelperAsync)(bin, ['devices']);
      const parsed = JSON.parse(raw.trim()) as unknown;
      if (!Array.isArray(parsed)) return [...cachedInputDevices];
      const next: PcAppInputDevice[] = [];
      for (const item of parsed) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const uid = typeof rec.uid === 'string' ? rec.uid.trim() : '';
        if (!uid) continue;
        const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : uid;
        const transport = typeof rec.transport === 'string' && rec.transport.trim() ? rec.transport.trim() : 'other';
        next.push({
          uid,
          name,
          transport,
          isDefault: rec.isDefault === true,
          isPhysical: rec.isPhysical === true,
          ...(rec.clamshellClosed === true ? { clamshellClosed: true } : {}),
        });
      }
      cachedInputDevices = next;
      deps.onInputDevicesChanged?.([...cachedInputDevices], selectedInputDevice);
    } catch (err) {
      logInvocationError('helper devices', err);
      // Keep cached devices on helper failure.
    }
    return [...cachedInputDevices];
  };

  const getSelectedInputDevice = (): string => selectedInputDevice;

  const setSelectedInputDevice = (rawUid: unknown): string => {
    if (typeof rawUid !== 'string') {
      throw new Error(`Invalid input device UID: ${String(rawUid)}`);
    }
    const next = rawUid.trim() || 'auto';
    selectedInputDevice = next;
    saveSelectedInputDevice(next);
    deps.onInputDevicesChanged?.([...cachedInputDevices], selectedInputDevice);
    return selectedInputDevice;
  };

    const waitForStopRequestedRemoteDrain = (
      utt: ActiveWorkerUtterance,
      timeoutMs: number,
      isCancelled: () => boolean,
      registerCancelWakeup?: (wake: () => void) => void,
    ): Promise<void> => {
      if (isCancelled() || controllerDisposed || activeRemoteSession?.utt !== utt || !utt.stopRequested) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const done = () => {
          if (settled) return;
          settled = true;
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          resolve();
        };
        registerCancelWakeup?.(done);
        utt.waitersForEnd.push(done);
        timer = setTimeout(done, timeoutMs);
        if (typeof timer.unref === 'function') {
          timer.unref();
        }
      });
    };

    const startRemoteSession = async (options: {
      sessionId: string;
      locale?: string;
      hotwords?: string[];
    }): Promise<{ ok: boolean; error?: string }> => {
      const rawSessionId: unknown = options?.sessionId;
      if (!isValidRemoteVoiceId(rawSessionId)) {
        appendVoiceLog('startRemoteSession rejected reason=invalid_session');
        return { ok: false, error: 'invalid_session' };
      }
      const sessionId = rawSessionId;
      if (controllerDisposed) {
        appendVoiceLog(`startRemoteSession rejected reason=not_ready detail=controller_disposed sessionId=${sessionId}`);
        return { ok: false, error: 'not_ready' };
      }
      if (pendingRemoteStarts.has(sessionId)) {
        appendVoiceLog(`startRemoteSession rejected reason=invalid_session detail=duplicate_pending sessionId=${sessionId}`);
        return { ok: false, error: 'invalid_session' };
      }
      const pendingEntry: PendingRemoteStart = { sessionId, aborted: false };
      pendingRemoteStarts.set(sessionId, pendingEntry);
      const clearPendingEntry = () => {
        pendingEntry.wakeOnCancel = undefined;
        if (pendingRemoteStarts.get(sessionId) === pendingEntry) {
          pendingRemoteStarts.delete(sessionId);
        }
      };
      const isPendingCancelled = () => controllerDisposed || pendingEntry.aborted;

      try {
        const hasLocalActiveInitial = Boolean(
          activeChild
          || (activeWorkerUtterance && activeWorkerUtterance.source !== 'remote'),
        );
        if (!hasLocalActiveInitial && activeRemoteSession?.utt.stopRequested) {
          appendVoiceLog(
            `startRemoteSession draining stopping remote session sessionId=${sessionId} prev=${activeRemoteSession.sessionId}`,
          );
          await waitForStopRequestedRemoteDrain(
            activeRemoteSession.utt,
            REMOTE_SESSION_STOP_DRAIN_WAIT_MS,
            isPendingCancelled,
            (wake) => {
              pendingEntry.wakeOnCancel = wake;
            },
          );
          pendingEntry.wakeOnCancel = undefined;
          if (isPendingCancelled()) {
            const detail = controllerDisposed ? 'controller_disposed' : 'cancelled';
            const reason = controllerDisposed ? 'not_ready' : 'cancelled';
            appendVoiceLog(`startRemoteSession rejected reason=${reason} detail=${detail} sessionId=${sessionId}`);
            return { ok: false, error: reason };
          }
        }
        const hasLocalActive = Boolean(
          activeChild
          || (activeWorkerUtterance && activeWorkerUtterance.source !== 'remote'),
        );
        if (hasLocalActive || activeRemoteSession !== null) {
          appendVoiceLog(
            `startRemoteSession rejected reason=busy detail=already_active localActive=${hasLocalActive} remoteActive=${activeRemoteSession !== null} sessionId=${sessionId}`,
          );
          return { ok: false, error: 'busy' };
        }
        if (!isDarwin && !isOnnxPlatform) {
          appendVoiceLog(`startRemoteSession rejected reason=not_ready detail=unsupported_platform sessionId=${sessionId}`);
          return { ok: false, error: 'not_ready' };
        }
        const variant = choiceToSpeechVariant(selectedModel);
        if (!variant) {
          appendVoiceLog(`startRemoteSession rejected reason=not_ready detail=invalid_model sessionId=${sessionId}`);
          return { ok: false, error: 'not_ready' };
        }
        const mlxSupported = await checkMlxSupported();
        if (isPendingCancelled()) {
          const detail = controllerDisposed ? 'controller_disposed' : 'cancelled';
          const reason = controllerDisposed ? 'not_ready' : 'cancelled';
          appendVoiceLog(`startRemoteSession rejected reason=${reason} detail=${detail} sessionId=${sessionId}`);
          return { ok: false, error: reason };
        }
        const notReadyDetail = !mlxSupported
          ? 'mlx_unsupported'
          : !downloader.isModelReadySync(variant)
            ? 'model_not_ready'
            : !shouldUseResidentMlxWorker()
              ? 'resident_worker_disabled'
              : null;
        if (notReadyDetail) {
          appendVoiceLog(`startRemoteSession rejected reason=not_ready detail=${notReadyDetail} sessionId=${sessionId}`);
          return { ok: false, error: 'not_ready' };
        }
        const alreadyReady = Boolean(mlxWorker && mlxWorker.variant === variant && mlxWorker.state === 'ready');
        const initialWorker = await ensureResidentMlxWorker(variant, { skipVerify: alreadyReady });
        if (isPendingCancelled()) {
          const detail = controllerDisposed ? 'controller_disposed' : 'cancelled';
          const reason = controllerDisposed ? 'not_ready' : 'cancelled';
          appendVoiceLog(`startRemoteSession rejected reason=${reason} detail=${detail} sessionId=${sessionId}`);
          return { ok: false, error: reason };
        }
        const worker = await waitForCleanResidentWorker(
          initialWorker,
          variant,
          () =>
            isPendingCancelled()
            || activeRemoteSession !== null
            || Boolean(activeChild || (activeWorkerUtterance && activeWorkerUtterance.source !== 'remote')),
          (wake) => {
            pendingEntry.wakeOnCancel = wake;
          },
        );
        pendingEntry.wakeOnCancel = undefined;
        if (isPendingCancelled()) {
          const detail = controllerDisposed ? 'controller_disposed' : 'cancelled';
          const reason = controllerDisposed ? 'not_ready' : 'cancelled';
          appendVoiceLog(`startRemoteSession rejected reason=${reason} detail=${detail} sessionId=${sessionId}`);
          return { ok: false, error: reason };
        }
        const postWorkerLocalActive = Boolean(
          activeChild
          || (activeWorkerUtterance && activeWorkerUtterance.source !== 'remote'),
        );
        if (postWorkerLocalActive || activeRemoteSession !== null) {
          appendVoiceLog(
            `startRemoteSession rejected reason=busy detail=post_worker_race localActive=${postWorkerLocalActive} remoteActive=${activeRemoteSession !== null} sessionId=${sessionId}`,
          );
          return { ok: false, error: 'busy' };
        }
        if (controllerDisposed || !worker || worker.state === 'stopping' || serveUnsupported) {
          const detail = controllerDisposed
            ? 'controller_disposed'
            : !worker
              ? 'worker_unavailable'
              : worker.state === 'stopping'
                ? 'worker_stopping'
                : 'serve_unsupported';
          appendVoiceLog(`startRemoteSession rejected reason=not_ready detail=${detail} sessionId=${sessionId}`);
          return { ok: false, error: 'not_ready' };
        }

        const utt: ActiveWorkerUtterance = {
          source: 'remote',
          sessionId,
          loggedFirstLevel: false,
          loggedFirstResult: false,
          remoteChunkCount: 0,
          remoteNonSilentChunkCount: 0,
          remoteLastResultLen: 0,
          waitersForEnd: [],
          onEvent: (payload) => {
            if (payload.type === 'start') {
              appendVoiceLog(`mlx serve remote ready sessionId=${sessionId}`);
              refreshRemoteIdleTimer(utt);
              emitRemoteEvent({ type: 'voice.session.ready', sessionId });
            } else if (payload.type === 'result') {
              const textLen = typeof payload.text === 'string' ? payload.text.trim().length : 0;
              utt.remoteLastResultLen = textLen;
              if (!utt.loggedFirstResult) {
                utt.loggedFirstResult = true;
                appendVoiceLog(
                  `remote first result sessionId=${sessionId} isFinal=${Boolean(payload.isFinal)} len=${textLen}`,
                );
              }
              if (payload.isFinal) {
                appendVoiceLog(`remote final result sessionId=${sessionId} len=${textLen}`);
              }
              refreshRemoteIdleTimer(utt);
              emitRemoteEvent({
                type: 'voice.session.result',
                sessionId,
                text: payload.text,
                isFinal: payload.isFinal,
              });
            } else if (payload.type === 'error') {
              emitRemoteEvent({
                type: 'voice.session.error',
                sessionId,
                code: sanitizeRemoteVoiceErrorCode(payload.code),
              });
            } else if (payload.type === 'end') {
              appendVoiceLog(
                `remote end sessionId=${sessionId} chunks=${utt.remoteChunkCount ?? 0} nonSilentChunks=${utt.remoteNonSilentChunkCount ?? 0} finalLen=${utt.remoteLastResultLen ?? 0}`,
              );
              clearRemoteIdleTimer();
              clearRemoteStopTimer();
              if (activeRemoteSession?.utt === utt) {
                activeRemoteSession = null;
              }
              emitRemoteProviderInfoChanged();
              if (!utt.remoteEnded) {
                utt.remoteEnded = true;
                emitRemoteEvent({ type: 'voice.session.end', sessionId });
              }
            }
          },
        };

        clearPendingEntry();
        worker.utterance = utt;
        activeWorkerUtterance = utt;
        activeRemoteSession = { sessionId, utt };

        const startCmd: { cmd: 'start_pcm'; locale?: string; hotwords?: string[] } = { cmd: 'start_pcm' };
        if (typeof options.locale === 'string' && options.locale.trim()) {
          startCmd.locale = options.locale.trim();
        }
        const hotwordsTerms = normalizePcAppVoiceHotwordsTerms(options.hotwords);
        if (hotwordsTerms) {
          startCmd.hotwords = hotwordsTerms;
        }
        appendVoiceLog(`mlx serve start_pcm variant=${variant} sessionId=${sessionId}`);
        let writeErr: unknown;
        if (
          worker.proc.stdin
          && !safeWriteChildStdin(worker.proc.stdin, `${JSON.stringify(startCmd)}\n`, {
            onError: (err) => { writeErr = err; },
          })
        ) {
          const rawErrCode = writeErr && typeof writeErr === 'object' ? (writeErr as { code?: unknown }).code : undefined;
          const safeErrCode = typeof rawErrCode === 'string' && REMOTE_WORKER_WRITE_ERRNO_ALLOWLIST.has(rawErrCode)
            ? rawErrCode
            : 'unknown';
          appendVoiceLog(`startRemoteSession rejected reason=worker_write_failed sessionId=${sessionId} code=${safeErrCode}`);
          clearRemoteIdleTimer();
          clearRemoteStopTimer();
          activeRemoteSession = null;
          if (activeWorkerUtterance === utt) {
            activeWorkerUtterance = null;
          }
          worker.utterance = null;
          shutdownMlxWorker(worker);
          emitRemoteProviderInfoChanged();
          return { ok: false, error: 'worker_write_failed' };
        }
        refreshRemoteIdleTimer(utt);
        emitRemoteProviderInfoChanged();
        return { ok: true };
      } finally {
        clearPendingEntry();
      }
    };

    const pushRemotePcm = (options: {
      sessionId: string;
      pcmBase64: string;
    }): { ok: boolean; error?: string } => {
      if (!activeRemoteSession || activeRemoteSession.sessionId !== options?.sessionId) {
        return { ok: false, error: 'session_not_found' };
      }
      if (!isValidPcmBase64Chunk(options.pcmBase64)) {
        return { ok: false, error: 'invalid_pcm' };
      }
      const worker = mlxWorker;
      if (!worker || worker.state === 'stopping' || worker.utterance !== activeRemoteSession.utt) {
        return { ok: false, error: 'session_not_found' };
      }
      const utt = activeRemoteSession.utt;
      const metrics = summarizeRemotePcmChunk(options.pcmBase64);
      utt.remoteChunkCount = (utt.remoteChunkCount ?? 0) + 1;
      if (metrics.nonSilent) {
        utt.remoteNonSilentChunkCount = (utt.remoteNonSilentChunkCount ?? 0) + 1;
      }
      if (utt.remoteChunkCount === 1) {
        appendVoiceLog(
          `remote first audio sessionId=${options.sessionId} chunkBytes=${metrics.byteLength} nonSilent=${metrics.nonSilent}`,
        );
      }
      if (worker.proc.stdin && !safeWriteChildStdin(worker.proc.stdin, `${JSON.stringify({ cmd: 'pcm', data: options.pcmBase64.trim() })}\n`)) {
        cleanupRemoteSession(utt, {
          sendWorkerAbort: false,
          errorCode: 'helper_error',
          emitEnd: true,
        });
        shutdownMlxWorker(worker);
        return { ok: false, error: 'worker_write_failed' };
      }
      refreshRemoteIdleTimer(utt);
      return { ok: true };
    };

    const stopRemoteSession = async (options: {
      sessionId: string;
      abort?: boolean;
    }): Promise<{ ok: boolean; error?: string }> => {
      const targetSessionId = typeof options?.sessionId === 'string' ? options.sessionId : '';
      if (!targetSessionId) {
        return { ok: false, error: 'session_not_found' };
      }
      const current = activeRemoteSession;
      if (targetSessionId === '*' && options.abort) {
        cancelPendingRemoteStarts('*');
        if (!current) return { ok: true };
        cleanupRemoteSession(current.utt, {
          sendWorkerAbort: true,
          shutdownIfNotReady: true,
          emitEnd: true,
        });
        return { ok: true };
      }
      const cancelledPending = options?.abort && targetSessionId !== '*'
        ? cancelPendingRemoteStarts(targetSessionId)
        : false;
      if (!current || current.sessionId !== targetSessionId) {
        if (cancelledPending) {
          return { ok: true };
        }
        return { ok: false, error: 'session_not_found' };
      }
      const { utt } = current;
      const worker = mlxWorker && mlxWorker.utterance === utt ? mlxWorker : null;

      clearRemoteIdleTimer();
      clearRemoteStopTimer();

      if (options.abort) {
        appendVoiceLog(
          `remote abort sessionId=${targetSessionId} chunks=${utt.remoteChunkCount ?? 0} nonSilentChunks=${utt.remoteNonSilentChunkCount ?? 0}`,
        );
        cleanupRemoteSession(utt, {
          sendWorkerAbort: true,
          shutdownIfNotReady: true,
          emitEnd: true,
        });
        return { ok: true };
      }

      if (!worker || worker.state === 'stopping') {
        cleanupRemoteSession(utt, {
          sendWorkerAbort: false,
          ...(!utt.remoteEnded && (utt.remoteLastResultLen ?? 0) === 0 ? { errorCode: 'helper_error' } : {}),
          emitEnd: true,
        });
        return { ok: true };
      }

      utt.stopRequested = true;
      appendVoiceLog(
        `remote stop sessionId=${targetSessionId} chunks=${utt.remoteChunkCount ?? 0} nonSilentChunks=${utt.remoteNonSilentChunkCount ?? 0} finalLen=${utt.remoteLastResultLen ?? 0}`,
      );
      if (worker.proc.stdin && !safeWriteChildStdin(worker.proc.stdin, `${JSON.stringify({ cmd: 'stop' })}\n`)) {
        cleanupRemoteSession(utt, {
          sendWorkerAbort: false,
          errorCode: 'helper_error',
          emitEnd: true,
        });
        shutdownMlxWorker(worker);
        return { ok: true };
      }

      await new Promise<void>((resolveStop) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearRemoteStopTimer();
          resolveStop();
        };
        utt.waitersForEnd.push(done);
        remoteStopTimer = setTimeout(() => {
          cleanupRemoteSession(utt, {
            sendWorkerAbort: true,
            shutdownIfNotReady: true,
            errorCode: 'session_timeout',
            emitEnd: true,
          });
          done();
        }, QWEN_LOCAL_FINALIZE_TIMEOUT_MS);
      });
      return { ok: true };
    };

    const registerIpc = (ipcMain: PcAppIpcMainLike) => {
    ipcMain.handle(PC_APP_VOICE_CHANNELS.getPermissions, async (event) => {
      assertTrustedSender(event);
      return getPermissions();
    });
    ipcMain.handle(PC_APP_VOICE_CHANNELS.requestPermissions, async (event) => {
      assertTrustedSender(event);
      return requestPermissions();
    });
    ipcMain.handle(PC_APP_VOICE_CHANNELS.openPrivacySettings, async (event, target) => {
      assertTrustedSender(event);
      return openPrivacySettings(target);
    });
    ipcMain.handle(PC_APP_VOICE_CHANNELS.startListening, async (event, opts) => {
      assertTrustedSender(event);
      const obj = opts && typeof opts === 'object' ? (opts as Record<string, unknown>) : {};
      return startListening({
        locale: typeof obj.locale === 'string' ? obj.locale : undefined,
        initialPcmBase64: typeof obj.initialPcmBase64 === 'string' ? obj.initialPcmBase64 : undefined,
        finalizeOnly: obj.finalizeOnly === true,
        hotwords: Array.isArray(obj.hotwords) ? obj.hotwords.filter((item): item is string => typeof item === 'string') : undefined,
        fallbackReason: typeof obj.fallbackReason === 'string' ? obj.fallbackReason : undefined,
        source: 'in-app',
        rendererEpoch,
      });
    });
    ipcMain.handle(PC_APP_VOICE_CHANNELS.stopListening, async (event, opts) => {
      assertTrustedSender(event);
      const abort = Boolean(opts && typeof opts === 'object' && (opts as { abort?: unknown }).abort);
      await stopListening({ abort });
    });
    ipcMain.handle(PC_APP_VOICE_CHANNELS.finalizePcmListening, async (event, opts) => {
      assertTrustedSender(event);
      const obj = opts && typeof opts === 'object' ? (opts as Record<string, unknown>) : {};
      return startListening({
        locale: typeof obj.locale === 'string' ? obj.locale : undefined,
        initialPcmBase64: typeof obj.pcmBase64 === 'string' ? obj.pcmBase64 : undefined,
        finalizeOnly: true,
        hotwords: Array.isArray(obj.hotwords) ? obj.hotwords.filter((item): item is string => typeof item === 'string') : undefined,
        fallbackReason: typeof obj.fallbackReason === 'string' ? obj.fallbackReason : undefined,
        source: 'in-app',
        rendererEpoch,
      });
    });
    ipcMain.handle(PC_APP_VOICE_CHANNELS.getSpeechModel, async (event) => {
      assertTrustedSender(event);
      return getSpeechModel();
    });
    ipcMain.handle(PC_APP_VOICE_CHANNELS.setSpeechModel, async (event, model) => {
      assertTrustedSender(event);
      return setSpeechModel(model);
    });
    ipcMain.handle(PC_APP_VOICE_CHANNELS.getSpeechModelStatus, async (event) => {
      assertTrustedSender(event);
      return getSpeechModelStatus();
    });
    ipcMain.handle(PC_APP_VOICE_CHANNELS.getInputDevices, async (event) => {
      assertTrustedSender(event);
      return getInputDevices();
    });
    ipcMain.handle(PC_APP_VOICE_CHANNELS.getInputDevice, async (event) => {
      assertTrustedSender(event);
      return getSelectedInputDevice();
    });
    ipcMain.handle(PC_APP_VOICE_CHANNELS.setInputDevice, async (event, uid) => {
      assertTrustedSender(event);
      return setSelectedInputDevice(uid);
    });
    ipcMain.handle(PC_APP_VOICE_CHANNELS.getRemoteProviderInfo, async (event) => {
      assertTrustedSender(event);
      remoteBridgeActivated = true;
      return getRemoteProviderInfo();
    });
    ipcMain.handle(PC_APP_VOICE_CHANNELS.startRemoteSession, async (event, opts) => {
      assertTrustedSender(event);
      remoteBridgeActivated = true;
      const rec = opts && typeof opts === 'object' ? (opts as Record<string, unknown>) : {};
      return startRemoteSession({
        sessionId: typeof rec.sessionId === 'string' ? rec.sessionId : '',
        locale: typeof rec.locale === 'string' ? rec.locale : undefined,
        hotwords: Array.isArray(rec.hotwords) ? rec.hotwords.filter((item): item is string => typeof item === 'string') : undefined,
      });
    });
    ipcMain.handle(PC_APP_VOICE_CHANNELS.pushRemotePcm, async (event, opts) => {
      assertTrustedSender(event);
      const rec = opts && typeof opts === 'object' ? (opts as Record<string, unknown>) : {};
      return pushRemotePcm({
        sessionId: typeof rec.sessionId === 'string' ? rec.sessionId : '',
        pcmBase64: typeof rec.pcmBase64 === 'string' ? rec.pcmBase64 : '',
      });
    });
    ipcMain.handle(PC_APP_VOICE_CHANNELS.stopRemoteSession, async (event, opts) => {
      assertTrustedSender(event);
      const rec = opts && typeof opts === 'object' ? (opts as Record<string, unknown>) : {};
      return stopRemoteSession({
        sessionId: typeof rec.sessionId === 'string' ? rec.sessionId : '',
        abort: Boolean(rec.abort),
      });
    });
  };

  const unregisterIpc = (ipcMain: PcAppIpcMainLike) => {
    for (const channel of [
      PC_APP_VOICE_CHANNELS.getPermissions,
      PC_APP_VOICE_CHANNELS.requestPermissions,
      PC_APP_VOICE_CHANNELS.openPrivacySettings,
      PC_APP_VOICE_CHANNELS.startListening,
      PC_APP_VOICE_CHANNELS.stopListening,
      PC_APP_VOICE_CHANNELS.finalizePcmListening,
      PC_APP_VOICE_CHANNELS.getSpeechModel,
      PC_APP_VOICE_CHANNELS.setSpeechModel,
      PC_APP_VOICE_CHANNELS.getSpeechModelStatus,
      PC_APP_VOICE_CHANNELS.getInputDevices,
      PC_APP_VOICE_CHANNELS.getInputDevice,
      PC_APP_VOICE_CHANNELS.setInputDevice,
      PC_APP_VOICE_CHANNELS.getRemoteProviderInfo,
      PC_APP_VOICE_CHANNELS.startRemoteSession,
      PC_APP_VOICE_CHANNELS.pushRemotePcm,
      PC_APP_VOICE_CHANNELS.stopRemoteSession,
    ]) {
      ipcMain.removeHandler?.(channel);
    }
  };

  return {
    isTrustedSender,
    appendLog: appendVoiceLog,
    getSpeechHelperPath: resolveSpeechHelperPath,
    getPermissions,
    requestPermissions,
    ensureMediaAccessOnWebPermissionRequest,
    openPrivacySettings,
    startListening,
    stopListening,
    revokeRendererCaptures: async (): Promise<void> => {
      rendererEpoch += 1;
      await stopListening({ abort: true, source: 'in-app' });
    },
    getSpeechModel,
    setSpeechModel,
    getSpeechModelStatus,
    getSpeechModelStatusSync: computeStatusSync,
    isLocalModelReadySync: (): boolean => {
      if (selectedModel === 'system') return true;
      const variant = choiceToSpeechVariant(selectedModel);
      if (!variant) return false;
      return Boolean(mlxWorker && mlxWorker.variant === variant && mlxWorker.state === 'ready');
    },
    getInputDevices,
    getInputDevicesSync: (): PcAppInputDevice[] => [...cachedInputDevices],
    getSelectedInputDevice,
    setSelectedInputDevice,
    getRemoteProviderInfo,
    startRemoteSession,
    pushRemotePcm,
    stopRemoteSession,
    subscribeRemoteEvents,
    warmSelectedSpeechModel: triggerDownloadIfSelected,
    registerIpc,
    unregisterIpc,
    dispose: async () => {
      controllerDisposed = true;
      cancelPendingRemoteStarts('*');
      clearRemoteIdleTimer();
      clearRemoteStopTimer();
      downloader.cancelActive();
      if (activeRemoteSession) {
        await stopRemoteSession({ sessionId: activeRemoteSession.sessionId, abort: true });
      }
      await stopListening({ abort: true });
      shutdownMlxWorker();
    },
  };
}
