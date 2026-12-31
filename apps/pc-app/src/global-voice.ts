import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path, { dirname, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { guardChildStdin, safeEndChildStdin, safeWriteChildStdin } from './child-stdin.js';
import { fileURLToPath } from 'node:url';
import { normalizePcAppLocale, tPcApp, type PcAppLocale } from './i18n.js';
import type { MatchPcAppMenuShortcutOptions, PcAppBeforeInputEventInput } from './menu.js';
import type { PcAppVoiceEvent } from './voice-ipc.js';
import {
  GLOBAL_VOICE_IPC_CHANNELS,
  normalizeGlobalVoiceEnginePreference,
  type GlobalVoiceDictationAck,
  type GlobalVoiceDictationCommand,
  type GlobalVoiceDictationEvent,
  type GlobalVoiceDictationEventEnvelope,
  type GlobalVoiceEnginePreference,
} from './shared-pc-voice-global.js';

export {
  GLOBAL_VOICE_IPC_CHANNELS,
  normalizeGlobalVoiceEnginePreference,
  type GlobalVoiceDictationAck,
  type GlobalVoiceDictationCommand,
  type GlobalVoiceDictationEvent,
  type GlobalVoiceDictationEventEnvelope,
  type GlobalVoiceEnginePreference,
};

const WIN_NTSTATUS_HINTS: Readonly<Record<number, string>> = {
  0xC0000135: 'STATUS_DLL_NOT_FOUND',
  0xC0000139: 'STATUS_ENTRYPOINT_NOT_FOUND',
  0xC0000142: 'STATUS_DLL_INIT_FAILED',
  0xC000007B: 'STATUS_INVALID_IMAGE_FORMAT',
  0xC0000005: 'STATUS_ACCESS_VIOLATION',
  0xC0000409: 'STATUS_STACK_BUFFER_OVERRUN',
};

export function isWinNtStatusCode(code: number | null | undefined, platform: NodeJS.Platform): code is number {
  return (
    platform === 'win32'
    && typeof code === 'number'
    && Number.isFinite(code)
    && (Math.trunc(code) < 0 || Math.trunc(code) > 0xFFFF)
  );
}

export function formatSpeechHelperExitCode(
  code: number | null | undefined,
  signal?: NodeJS.Signals | null,
  platform: NodeJS.Platform = process.platform,
): string {
  if (typeof code === 'number' && Number.isFinite(code)) {
    const intCode = Math.trunc(code);
    if (isWinNtStatusCode(intCode, platform)) {
      const unsigned = intCode >>> 0;
      const hex = `0x${unsigned.toString(16).toUpperCase().padStart(8, '0')}`;
      const hint = WIN_NTSTATUS_HINTS[unsigned];
      return hint ? `${intCode} (${hex} ${hint})` : `${intCode} (${hex})`;
    }
    return String(intCode);
  }
  if (signal) {
    return `signal=${signal}`;
  }
  return 'null';
}

export function createRateLimitedHelperErrorLogger(
  appendLog: (message: string) => void,
  platform: NodeJS.Platform,
  dedupeMs = 60_000,
): {
  logInvocationError: (label: string, err: unknown) => void;
  logExit: (label: string, code: number | null | undefined, signal?: NodeJS.Signals | null) => void;
} {
  const lastLogTimestamps = new Map<string, number>();
  const emitOnce = (dedupeKey: string, line: string): void => {
    const now = Date.now();
    const lastTs = lastLogTimestamps.get(dedupeKey);
    if (lastTs !== undefined && now - lastTs < dedupeMs) return;
    lastLogTimestamps.set(dedupeKey, now);
    appendLog(line);
  };
  return {
    logInvocationError: (label, err) => {
      const rec = err && typeof err === 'object' ? (err as { code?: unknown; signal?: unknown; message?: unknown }) : null;
      const rawCode = rec?.code;
      const codeText = typeof rawCode === 'number'
        ? formatSpeechHelperExitCode(rawCode, null, platform)
        : typeof rawCode === 'string' && rawCode.trim()
          ? rawCode.trim()
          : 'unknown';
      const signalText = typeof rec?.signal === 'string' && rec.signal.trim() ? rec.signal.trim() : 'null';
      const rawMsg = typeof rec?.message === 'string'
        ? rec.message
        : err instanceof Error
          ? err.message
          : String(err ?? '');
      const msg = rawMsg.replaceAll('\r', ' ').replaceAll('\n', ' ').trim().slice(0, 240);
      emitOnce(
        `${label}|${codeText}|${signalText}`,
        `${label} failed code=${codeText} signal=${signalText}${msg ? ` message=${msg}` : ''}`,
      );
    },
    logExit: (label, code, signal = null) => {
      const codeText = formatSpeechHelperExitCode(code, null, platform);
      const signalText = signal ?? 'null';
      emitOnce(
        `${label}|exit|${codeText}|${signalText}`,
        `${label} exit code=${codeText} signal=${signalText}`,
      );
    },
  };
}

export const GLOBAL_VOICE_LEVEL_MIN_INTERVAL_MS = 66;
export const GLOBAL_VOICE_TAB_DOUBLE_TAP_MS = 300;
export const GLOBAL_VOICE_RECENT_MESSAGES_MAX = 5;
export const GLOBAL_VOICE_RECENT_MESSAGE_MAX_CHARS = 360;
export const GLOBAL_VOICE_OVERLAY_MAX_HEIGHT = 580;
export const GLOBAL_VOICE_OVERLAY_FALLBACK_MAX_HEIGHT = 480;
export const GLOBAL_VOICE_SEND_ACK_TIMEOUT_MS = 10_000;

export type GlobalVoiceActiveSessionState = 'running' | 'idle' | 'waiting' | 'error' | 'stopped';

export interface GlobalVoiceRecentMessage {
  role: 'user' | 'assistant';
  text: string;
  ts?: number;
}

export interface GlobalVoiceActiveTarget {
  relayOrigin?: string | null;
  accountUserId?: string | null;
  serverId: string;
  serverName: string;
  sessionName: string;
  label: string;
  isSub: boolean;
  state: GlobalVoiceActiveSessionState;
  recentMessages: GlobalVoiceRecentMessage[];
}

export function isSameGlobalVoiceTargetIdentity(
  a: GlobalVoiceActiveTarget | null | undefined,
  b: GlobalVoiceActiveTarget | null | undefined,
): boolean {
  if (!a || !b) return false;
  return (
    (a.relayOrigin ?? '') === (b.relayOrigin ?? '')
    && (a.accountUserId ?? '') === (b.accountUserId ?? '')
    && a.serverId === b.serverId
    && a.sessionName === b.sessionName
  );
}

export interface GlobalVoiceSendRequest {
  requestId: string;
  text: string;
  target: GlobalVoiceActiveTarget | null;
}

export interface GlobalVoiceSendResult {
  ok: boolean;
  sessionLabel?: string;
  error?: string;
}

const VALID_ACTIVE_SESSION_STATES = new Set<GlobalVoiceActiveSessionState>([
  'running',
  'idle',
  'waiting',
  'error',
  'stopped',
]);

export function stripLoneSurrogates(text: string): string {
  let out = '';
  let lastClean = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      out += text.slice(lastClean, i);
      lastClean = i + 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      out += text.slice(lastClean, i);
      lastClean = i + 1;
    }
  }
  return lastClean === 0 ? text : `${out}${text.slice(lastClean)}`;
}

export function sliceUnicodeSafe(text: string, maxCodeUnits: number): string {
  const clean = stripLoneSurrogates(text);
  if (maxCodeUnits <= 0) return '';
  if (clean.length <= maxCodeUnits) return clean;
  let end = maxCodeUnits;
  const prev = clean.charCodeAt(end - 1);
  const next = clean.charCodeAt(end);
  if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    end -= 1;
  }
  return clean.slice(0, end);
}

function normalizeBoundedString(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  const cleaned = stripLoneSurrogates(
    raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' '),
  ).trim();
  if (!cleaned) return '';
  return sliceUnicodeSafe(cleaned, maxLen).trim();
}

export function normalizeGlobalVoiceActiveTarget(raw: unknown): GlobalVoiceActiveTarget | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const serverId = normalizeBoundedString(obj.serverId, 160);
  const sessionName = normalizeBoundedString(obj.sessionName, 256);
  if (!serverId || !sessionName) return null;
  let relayOrigin: string | undefined;
  const rawRelayOrigin = normalizeBoundedString(obj.relayOrigin, 256);
  if (rawRelayOrigin) {
    try {
      const parsed = new URL(rawRelayOrigin);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        relayOrigin = parsed.origin;
      }
    } catch {
      relayOrigin = undefined;
    }
  }
  const accountUserId = normalizeBoundedString(obj.accountUserId, 160) || undefined;
  const serverName = normalizeBoundedString(obj.serverName, 128) || serverId;
  const label = normalizeBoundedString(obj.label, 128) || sessionName;
  const isSub = obj.isSub === true;
  const rawState = typeof obj.state === 'string' ? obj.state.trim() : '';
  const state: GlobalVoiceActiveSessionState = VALID_ACTIVE_SESSION_STATES.has(rawState as GlobalVoiceActiveSessionState)
    ? (rawState as GlobalVoiceActiveSessionState)
    : 'idle';
  const rawMsgs = Array.isArray(obj.recentMessages) ? obj.recentMessages : [];
  const recentMessages: GlobalVoiceRecentMessage[] = [];
  for (const entry of rawMsgs) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const role = rec.role === 'user' || rec.role === 'assistant' ? rec.role : null;
    const text = normalizeBoundedString(rec.text, GLOBAL_VOICE_RECENT_MESSAGE_MAX_CHARS);
    if (!role || !text) continue;
    const ts = typeof rec.ts === 'number' && Number.isFinite(rec.ts) ? rec.ts : undefined;
    recentMessages.push(ts !== undefined ? { role, text, ts } : { role, text });
  }
  const boundedMessages = recentMessages.slice(-GLOBAL_VOICE_RECENT_MESSAGES_MAX);
  return {
    ...(relayOrigin ? { relayOrigin } : {}),
    ...(accountUserId ? { accountUserId } : {}),
    serverId,
    serverName,
    sessionName,
    label,
    isSub,
    state,
    recentMessages: boundedMessages,
  };
}

export interface GlobalVoiceWindowLike {
  isDestroyed?(): boolean;
  isFocused?(): boolean;
}

export interface GlobalVoiceOverlayWorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CreateGlobalVoiceOverlayWindowOptions {
  width: number;
  height: number;
  x?: number;
  y?: number;
  frame: false;
  transparent: true;
  focusable: false;
  alwaysOnTop: true;
  skipTaskbar: true;
  resizable: false;
  movable: false;
  minimizable: false;
  maximizable: false;
  closable: false;
  hasShadow: false;
  show: false;
  webPreferences: {
    contextIsolation: true;
    nodeIntegration: false;
    sandbox: true;
  };
}

export interface GlobalVoiceOverlayWebContentsLike {
  isDestroyed?(): boolean;
  isLoading?(): boolean;
  once?(event: 'did-finish-load', listener: () => void): unknown;
  executeJavaScript?(code: string, userGesture?: boolean): Promise<unknown>;
}

export interface GlobalVoiceOverlayWindowLike {
  isDestroyed?(): boolean;
  loadURL(url: string): Promise<void> | void;
  showInactive?(): void;
  hide?(): void;
  close?(): void;
  destroy?(): void;
  setAlwaysOnTop?(flag: boolean, level?: string): void;
  setIgnoreMouseEvents?(ignore: boolean, options?: { forward?: boolean }): void;
  setBounds?(bounds: { x: number; y: number; width: number; height: number }): void;
  webContents: GlobalVoiceOverlayWebContentsLike;
}

export interface GlobalVoicePasteResult {
  stdout: string;
}

export interface PcAppGlobalVoiceDeps {
  platform: NodeJS.Platform;
  userDataDir: string;
  resourcesPath?: string;
  iconPath?: string | null;
  getLocale: () => PcAppLocale | string;
  getMainWindow: () => GlobalVoiceWindowLike | null;
  getSpeechHelperPath: () => string | null;
  voice: {
    isLocalModelReadySync?(): boolean;
    startListening(options?: {
      locale?: string;
      source?: 'in-app' | 'global';
      onEvent?: (event: PcAppVoiceEvent) => void;
    }): Promise<{ ok: boolean; error?: string; target?: 'mic' | 'speech' }>;
    stopListening(options?: { abort?: boolean }): Promise<void>;
  };
  remoteDictation?: {
    getPreferredEngine(): GlobalVoiceEnginePreference;
    start(options: {
      sessionId: string;
      locale?: string;
      onEvent: (event: PcAppVoiceEvent) => void;
    }): Promise<{ ok: boolean; error?: string; fallbackLocal?: boolean }>;
    stop(options: { sessionId: string; abort?: boolean }): Promise<void>;
  };
  createOverlayWindow?: (options: CreateGlobalVoiceOverlayWindowOptions) => GlobalVoiceOverlayWindowLike | null;
  getOverlayWorkArea?: () => GlobalVoiceOverlayWorkArea | null;
  spawnHelper?: (binPath: string, args: string[]) => ChildProcess;
  runPasteHelper?: (binPath: string, args: string[], stdinText: string) => Promise<string>;
  sendToActiveSession?: (request: GlobalVoiceSendRequest) => Promise<GlobalVoiceSendResult>;
  onSendToActiveSuccess?: (text: string, sessionLabel: string) => void;
  onSendToActiveFallback?: (
    text: string,
    reason: 'no_active_session' | 'send_failed',
    sessionLabel?: string,
    error?: string,
  ) => void;
  onStateChanged?: (enabled: boolean) => void;
  onError?: (code: string, message?: string) => void;
  onAccessibilityDenied?: (text: string) => void;
  onUipiDenied?: (text: string) => void;
  onWinOverlayBoundsChanged?: (bounds: GlobalVoiceOverlayWorkArea | null) => void;
  log?: (message: string) => void;
  now?: () => number;
}

export interface PcAppGlobalVoiceController {
  isEnabled(): boolean;
  isActive(): boolean;
  start(): void;
  setEnabled(enabled: boolean): Promise<boolean>;
  setActiveTarget(target: GlobalVoiceActiveTarget | null): void;
  getActiveTarget(): GlobalVoiceActiveTarget | null;
  handleForegroundKeyInput(
    input: PcAppBeforeInputEventInput,
    options?: MatchPcAppMenuShortcutOptions,
  ): boolean;
  toggleDictation(): Promise<void>;
  dispose(): Promise<void>;
}

/**
 * Atomic file-backed persistence for the PC App global voice toggle (`global-voice.json`).
 */
export class PcAppGlobalVoiceStore {
  private readonly filePath: string;

  constructor(userDataDir: string, fileName = 'global-voice.json') {
    this.filePath = path.join(userDataDir, fileName);
  }

  load(): boolean | null {
    try {
      const raw = readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as { version?: unknown; enabled?: unknown } | null;
      if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) return null;
      return typeof parsed.enabled === 'boolean' ? parsed.enabled : null;
    } catch {
      return null;
    }
  }

  save(enabled: boolean): void {
    const dir = path.dirname(this.filePath);
    const tmpPath = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(
        tmpPath,
        JSON.stringify({ version: 1, enabled }, null, 2),
        { encoding: 'utf8', mode: 0o600 },
      );
      renameSync(tmpPath, this.filePath);
    } catch {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Fail soft on unwritable userDataDir.
      }
    }
  }
}

function isAsarArchivePath(filePath: string): boolean {
  return filePath.includes('.asar/') || filePath.includes('.asar\\');
}

export function resolveGlobalVoiceOverlayIconPath(options?: {
  platform?: NodeJS.Platform;
  resourcesPath?: string;
  moduleDir?: string;
}): string | null {
  const moduleDir = options?.moduleDir ?? dirname(fileURLToPath(import.meta.url));
  const candidates: string[] = [];
  if (options?.resourcesPath) {
    if (options?.platform !== 'win32') {
      candidates.push(join(options.resourcesPath, 'icon.icns'));
    }
    candidates.push(join(options.resourcesPath, 'build', 'icon.png'));
    candidates.push(join(options.resourcesPath, 'icon.png'));
  }
  candidates.push(resolve(moduleDir, '../../build/icon.png'));
  candidates.push(resolve(moduleDir, '../build/icon.png'));
  return candidates.find((p) => !isAsarArchivePath(p) && existsSync(p)) ?? null;
}

export const WIN_OVERLAY_WIDTH = 344;
export const WIN_OVERLAY_MIN_ACTIVE_WIDTH = 440;
export const WIN_OVERLAY_MAX_WIDTH = 680;
export const WIN_OVERLAY_SPLIT_MAX_WIDTH = 820;
export const WIN_OVERLAY_HEIGHT = 68;
export const WIN_OVERLAY_MAX_HEIGHT = GLOBAL_VOICE_OVERLAY_MAX_HEIGHT;
const WIN_OVERLAY_EDGE_MARGIN = 16;
const WIN_OVERLAY_BOTTOM_MARGIN = 28;
const WIN_OVERLAY_HEADER_OVERHEAD_HEIGHT = 46;
const WIN_OVERLAY_FOOTER_HEIGHT = 24;
const WIN_OVERLAY_LIVE_BOX_CHROME_HEIGHT = 24; // 6px gap + 16px vertical padding + 2px border
const WIN_OVERLAY_LINE_HEIGHT_PX = 20;
const WIN_OVERLAY_SPLIT_MIN_AVAIL_WIDTH = 520;
const WIN_OVERLAY_BAR_COUNT = 16;

const WIN_OVERLAY_FOOTER_ITEM_GAP = 10;
const WIN_OVERLAY_FOOTER_ROW_HEIGHT = 18;
const WIN_OVERLAY_FOOTER_ROW_GAP = 4;

export interface VoiceHudHintItem {
  key: string;
  label: string;
}

export function estimateWinOverlayFooterItemWidth(item: VoiceHudHintItem): number {
  const keyPx = Math.ceil(measureWinOverlayLineUnits(item.key) * 6.8);
  const labelPx = Math.ceil(measureWinOverlayLineUnits(item.label) * 6.9);
  return 14 + keyPx + 4 + labelPx + 6;
}

export function planWinOverlayFooterRows(
  items: VoiceHudHintItem[],
  containerInnerWidth: number,
): VoiceHudHintItem[][] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const maxW = Math.max(80, Math.floor(containerInnerWidth));
  const rows: VoiceHudHintItem[][] = [];
  let currentRow: VoiceHudHintItem[] = [];
  let rowWidth = 0;
  for (const item of items) {
    const itemW = estimateWinOverlayFooterItemWidth(item);
    const nextWidth = currentRow.length === 0 ? itemW : rowWidth + WIN_OVERLAY_FOOTER_ITEM_GAP + itemW;
    if (currentRow.length > 0 && nextWidth > maxW) {
      rows.push(currentRow);
      currentRow = [item];
      rowWidth = itemW;
    } else {
      currentRow.push(item);
      rowWidth = nextWidth;
    }
  }
  if (currentRow.length > 0) rows.push(currentRow);
  return rows;
}

function measureWinOverlayFooterHeight(items: VoiceHudHintItem[], containerInnerWidth: number): number {
  const rows = planWinOverlayFooterRows(items, containerInnerWidth);
  if (rows.length === 0) return 0;
  return rows.length * WIN_OVERLAY_FOOTER_ROW_HEIGHT + Math.max(0, rows.length - 1) * WIN_OVERLAY_FOOTER_ROW_GAP;
}

export function buildVoiceHudHintItems(
  locale: PcAppLocale | string | undefined,
  hasTarget: boolean,
  previewExpanded: boolean,
): VoiceHudHintItem[] {
  if (hasTarget) {
    return [
      { key: 'Space', label: tPcApp(locale, 'voiceHud.keycap.paste') },
      { key: '2×Tab', label: tPcApp(locale, 'voiceHud.keycap.send') },
      {
        key: 'Tab',
        label: tPcApp(locale, previewExpanded ? 'voiceHud.keycap.collapse' : 'voiceHud.keycap.preview'),
      },
      { key: 'Esc', label: tPcApp(locale, 'voiceHud.keycap.cancel') },
    ];
  }
  return [
    { key: 'Space', label: tPcApp(locale, 'voiceHud.keycap.paste') },
    { key: 'Esc', label: tPcApp(locale, 'voiceHud.keycap.cancel') },
  ];
}

export interface WinOverlayLayoutOptions {
  hasFooterHint?: boolean;
  previewExpanded?: boolean;
  recentMessages?: GlobalVoiceRecentMessage[];
  hasActiveSession?: boolean;
  locale?: PcAppLocale | string;
  hintItems?: VoiceHudHintItem[];
}

export interface WinOverlayLayoutBounds {
  width: number;
  height: number;
  x?: number;
  y?: number;
  textMaxHeight: number;
  contextMaxHeight: number;
}

function measureWinOverlayLineUnits(line: string): number {
  let units = 0;
  for (const ch of line) {
    const cp = ch.codePointAt(0) ?? 0;
    // CJK, Hangul, Kana, fullwidth forms, and astral symbols (emoji) take roughly 2x ASCII width.
    if (
      cp > 0xffff
      || (cp >= 0x1100 && (
        cp <= 0x115f
        || cp === 0x2329
        || cp === 0x232a
        || (cp >= 0x2e80 && cp <= 0x303e)
        || (cp >= 0x3040 && cp <= 0xa4cf)
        || (cp >= 0xac00 && cp <= 0xd7a3)
        || (cp >= 0xf900 && cp <= 0xfaff)
        || (cp >= 0xfe10 && cp <= 0xfe6f)
        || (cp >= 0xff00 && cp <= 0xff60)
        || (cp >= 0xffe0 && cp <= 0xffe6)
      ))
    ) {
      units += 1.85;
    } else {
      units += 1;
    }
  }
  return units;
}

export function computeWinOverlayLayout(
  text = '',
  workArea?: GlobalVoiceOverlayWorkArea | null,
  options?: WinOverlayLayoutOptions,
): WinOverlayLayoutBounds {
  const workAreaWidth =
    workArea && Number.isFinite(workArea.width) ? Math.max(160, Math.floor(workArea.width)) : null;
  const workAreaHeight =
    workArea && Number.isFinite(workArea.height) ? Math.max(120, Math.floor(workArea.height)) : null;

  const availWidth =
    workAreaWidth !== null
      ? Math.max(160, workAreaWidth - WIN_OVERLAY_EDGE_MARGIN * 2)
      : WIN_OVERLAY_SPLIT_MAX_WIDTH;
  const maxSingleWidth = Math.min(WIN_OVERLAY_MAX_WIDTH, availWidth);
  const maxSplitWidth = Math.min(WIN_OVERLAY_SPLIT_MAX_WIDTH, availWidth);
  const preferredBaseWidth = options?.hasActiveSession || options?.hasFooterHint
    ? WIN_OVERLAY_MIN_ACTIVE_WIDTH
    : WIN_OVERLAY_WIDTH;
  const minWidth = Math.min(preferredBaseWidth, maxSingleWidth);
  const effectiveCap =
    workAreaHeight !== null
      ? Math.min(
          WIN_OVERLAY_MAX_HEIGHT,
          Math.max(WIN_OVERLAY_HEIGHT, Math.floor(workAreaHeight * 0.65), Math.min(WIN_OVERLAY_HEIGHT, workAreaHeight - 40)),
          Math.max(WIN_OVERLAY_HEIGHT, workAreaHeight - 40),
        )
      : GLOBAL_VOICE_OVERLAY_FALLBACK_MAX_HEIGHT;
  const footerHeight = options?.hasFooterHint ? WIN_OVERLAY_FOOTER_HEIGHT : 0;
  const baseHeight = WIN_OVERLAY_HEIGHT + footerHeight;
  const minHeight = Math.min(baseHeight, effectiveCap);

  const recentMessages =
    options?.hasActiveSession === false
      ? []
      : (Array.isArray(options?.recentMessages) ? options.recentMessages : []);
  const previewExpanded = options?.previewExpanded === true;
  const shownMessages = previewExpanded
    ? recentMessages
    : (() => {
        const latestAssistant = pickCollapsedContextMessage(recentMessages);
        return latestAssistant ? [latestAssistant] : [];
      })();
  const hasContext = shownMessages.length > 0;
  const isSplit = hasContext && availWidth >= WIN_OVERLAY_SPLIT_MIN_AVAIL_WIDTH;
  const footerItems = options?.hasFooterHint
    ? (Array.isArray(options.hintItems) && options.hintItems.length > 0
        ? options.hintItems
        : buildVoiceHudHintItems(options.locale ?? 'ru', options.hasActiveSession !== false, previewExpanded))
    : [];

  const trimmed = typeof text === 'string' ? text.trim() : '';

  if (isSplit) {
    let maxTextPx = 0;
    if (trimmed.length > 0) {
      for (const line of trimmed.split(/\r?\n/)) {
        const linePx = Math.ceil(measureWinOverlayLineUnits(line) * 7.4);
        if (linePx > maxTextPx) maxTextPx = linePx;
      }
    }
    let maxCtxPx = 0;
    for (const msg of shownMessages) {
      if (!msg) continue;
      const px = Math.ceil((measureWinOverlayLineUnits(msg.text) + 6) * 6.3);
      if (px > maxCtxPx) maxCtxPx = px;
    }

    const leftDesired = Math.min(400, Math.max(280, maxTextPx + 64));
    const rightBaseMin = previewExpanded ? (maxTextPx > 320 ? 420 : 320) : 260;
    const rightDesired = Math.min(420, Math.max(rightBaseMin, maxCtxPx + 44));
    const desiredTotalWidth = Math.max(
      Math.min(640, maxSplitWidth),
      leftDesired + rightDesired,
    );
    const width = Math.min(maxSplitWidth, Math.max(Math.min(540, maxSplitWidth), desiredTotalWidth));
    const leftWidth = Math.max(230, Math.min(400, Math.round(width * 0.46)));
    const rightWidth = Math.max(230, width - leftWidth);
    const leftInnerWidth = Math.max(140, leftWidth - 50);
    const splitFooterInnerWidth = Math.max(140, Math.floor((width - 2) * 0.46) - 28);
    const rightInnerWidth = Math.max(140, rightWidth - 28);

    const splitFooterHeight = measureWinOverlayFooterHeight(footerItems, splitFooterInnerWidth);
    const leftChromeHeight = 26 + 24 + 8 + 18 + (splitFooterHeight > 0 ? 8 + splitFooterHeight : 0);

    let wrappedTextLines = 1;
    if (trimmed.length > 0) {
      wrappedTextLines = 0;
      for (const line of trimmed.split(/\r?\n/)) {
        const linePx = measureWinOverlayLineUnits(line) * 7.4 * 1.06;
        wrappedTextLines += Math.max(1, Math.ceil(linePx / leftInnerWidth));
      }
    }
    const desiredLeftHeight = leftChromeHeight + Math.max(1, wrappedTextLines) * WIN_OVERLAY_LINE_HEIGHT_PX + 2;

    let totalCtxLines = 0;
    for (const msg of shownMessages) {
      const units = measureWinOverlayLineUnits(msg.text) + 5;
      totalCtxLines += Math.max(1, Math.ceil((units * 6.2 * 1.06) / rightInnerWidth));
    }
    const rawCtxHeight = 8 + totalCtxLines * 16 + Math.max(0, shownMessages.length - 1) * 5;
    const rightHeaderAndPad = 24 + 26 + 8;
    const expandedCtxCap = Math.max(72, Math.floor((effectiveCap - rightHeaderAndPad) * 0.85));
    const collapsedCtxCap = Math.max(44, Math.min(80, rawCtxHeight));
    const ctxCap = previewExpanded ? Math.min(expandedCtxCap, Math.max(88, Math.floor(effectiveCap * 0.72))) : collapsedCtxCap;
    const desiredRightHeight = rightHeaderAndPad + Math.min(ctxCap, rawCtxHeight);

    const height = Math.max(minHeight, Math.min(effectiveCap, Math.max(132, desiredLeftHeight, desiredRightHeight)));
    const textMaxHeight = Math.max(36, height - leftChromeHeight);
    const contextMaxHeight = Math.max(44, Math.min(ctxCap, height - rightHeaderAndPad));

    if (!workArea) {
      return { width, height, textMaxHeight, contextMaxHeight };
    }
    const x = Math.round(workArea.x + Math.max(0, (workArea.width - width) / 2));
    const rawY = workArea.y + workArea.height - height - WIN_OVERLAY_BOTTOM_MARGIN;
    const y = Math.round(Math.max(workArea.y + 8, Math.min(rawY, workArea.y + workArea.height - height)));
    return { x, y, width, height, textMaxHeight, contextMaxHeight };
  }

  let width = minWidth;
  if (trimmed.length > 0 || hasContext) {
    const charPx = 7.4;
    let maxSingleLinePx = 0;
    if (trimmed.length > 0) {
      for (const line of trimmed.split(/\r?\n/)) {
        const linePx = Math.ceil(measureWinOverlayLineUnits(line) * charPx);
        if (linePx > maxSingleLinePx) maxSingleLinePx = linePx;
      }
    }
    if (hasContext) {
      for (const msg of shownMessages) {
        if (!msg) continue;
        const px = Math.ceil((measureWinOverlayLineUnits(msg.text) + 6) * 6.2);
        if (px > maxSingleLinePx) maxSingleLinePx = px;
      }
    }
    width = Math.max(minWidth, Math.min(maxSingleWidth, maxSingleLinePx + 54));
  }

  const leftPaneInnerWidth = Math.max(120, width - 30);
  const textInnerWidth = Math.max(100, width - 52);
  const actualSingleFooterHeight = measureWinOverlayFooterHeight(footerItems, leftPaneInnerWidth);
  const footerWithGap = actualSingleFooterHeight > 0 ? 6 + actualSingleFooterHeight : 0;

  let wrappedLines = 0;
  if (trimmed.length > 0) {
    const charPx = 7.4;
    for (const line of trimmed.split(/\r?\n/)) {
      const units = measureWinOverlayLineUnits(line);
      const linePx = units * charPx * 1.06;
      wrappedLines += Math.max(1, Math.ceil(linePx / textInnerWidth));
    }
  }

  let contextHeight = 0;
  let contextMaxHeight = 0;
  if (hasContext) {
    const nonCtxOverhead =
      WIN_OVERLAY_HEADER_OVERHEAD_HEIGHT
      + footerWithGap
      + (trimmed.length > 0 ? WIN_OVERLAY_LIVE_BOX_CHROME_HEIGHT + WIN_OVERLAY_LINE_HEIGHT_PX : 0);
    const maxAvailCtx = Math.max(24, effectiveCap - nonCtxOverhead - 6);
    if (previewExpanded) {
      let totalLines = 0;
      for (const msg of shownMessages) {
        const units = measureWinOverlayLineUnits(msg.text) + 5;
        totalLines += Math.max(1, Math.ceil((units * 6.1 * 1.06) / Math.max(100, leftPaneInnerWidth - 8)));
      }
      const rawCtx = 8 + totalLines * 16 + Math.max(0, shownMessages.length - 1) * 5;
      const capCtx = Math.max(40, Math.min(180, Math.floor(effectiveCap * 0.38), maxAvailCtx));
      contextMaxHeight = capCtx;
      contextHeight = Math.min(capCtx, rawCtx);
    } else {
      const single = shownMessages[0];
      const units = single ? measureWinOverlayLineUnits(single.text) + 5 : 0;
      const lines = single ? Math.min(2, Math.max(1, Math.ceil((units * 6.1 * 1.06) / Math.max(100, leftPaneInnerWidth - 8)))) : 0;
      contextMaxHeight = Math.min(42, maxAvailCtx);
      contextHeight = lines > 0 ? Math.min(contextMaxHeight, 8 + lines * 16) : 0;
    }
  }

  const contextWithGap = contextHeight > 0 ? 6 + contextHeight : 0;
  const nonTextOverhead = WIN_OVERLAY_HEADER_OVERHEAD_HEIGHT + footerWithGap + contextWithGap;
  let height = Math.min(effectiveCap, Math.max(minHeight, nonTextOverhead));
  let textMaxHeight = 0;

  if (trimmed.length > 0) {
    if (!options?.hasFooterHint && !hasContext && wrappedLines <= 1) {
      height = minHeight;
      textMaxHeight = WIN_OVERLAY_LINE_HEIGHT_PX;
    } else {
      const desiredHeight =
        nonTextOverhead + WIN_OVERLAY_LIVE_BOX_CHROME_HEIGHT + wrappedLines * WIN_OVERLAY_LINE_HEIGHT_PX + 2;
      height = Math.max(minHeight, Math.min(effectiveCap, desiredHeight));
      textMaxHeight = Math.max(
        WIN_OVERLAY_LINE_HEIGHT_PX,
        height - nonTextOverhead - WIN_OVERLAY_LIVE_BOX_CHROME_HEIGHT,
      );
    }
  }

  if (!workArea) {
    return { width, height, textMaxHeight, contextMaxHeight };
  }
  const x = Math.round(workArea.x + Math.max(0, (workArea.width - width) / 2));
  const rawY = workArea.y + workArea.height - height - WIN_OVERLAY_BOTTOM_MARGIN;
  const y = Math.round(Math.max(workArea.y + 8, Math.min(rawY, workArea.y + workArea.height - height)));
  return { x, y, width, height, textMaxHeight, contextMaxHeight };
}

function pickCollapsedContextMessage(messages: GlobalVoiceRecentMessage[]): GlobalVoiceRecentMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'assistant') return messages[i];
  }
  return undefined;
}

export function buildWinOverlayDataUri(iconPath: string | null): string {
  let iconSrc = '';
  if (iconPath && existsSync(iconPath)) {
    try {
      const ext = path.extname(iconPath).toLowerCase();
      const mime = ext === '.png' ? 'image/png' : ext === '.ico' ? 'image/x-icon' : '';
      if (mime) {
        iconSrc = `data:${mime};base64,${readFileSync(iconPath).toString('base64')}`;
      }
    } catch {
      iconSrc = '';
    }
  }
  const robotSvgFallback =
    'data:image/svg+xml;utf8,' +
    encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#1e293b"/><circle cx="11" cy="15" r="2.5" fill="#22d3ee"/><circle cx="21" cy="15" r="2.5" fill="#22d3ee"/><rect x="10" y="21" width="12" height="2" rx="1" fill="#94a3b8"/></svg>',
    );
  const imgUrl = iconSrc || robotSvgFallback;
  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  html, body {
    margin: 0; padding: 0; width: 100%; height: 100%;
    background: transparent; overflow: hidden;
    pointer-events: none; user-select: none;
    font-family: "Segoe UI", system-ui, -apple-system, sans-serif;
  }
  .pill {
    box-sizing: border-box;
    width: 100%; height: 100%;
    padding: 0;
    border-radius: 18px;
    background: rgba(15, 23, 42, 0.94);
    border: 1px solid rgba(255, 255, 255, 0.12);
    display: flex; flex-direction: column; overflow: hidden;
  }
  .pill.split {
    flex-direction: row; align-items: stretch;
  }
  .left-pane {
    width: 100%; height: 100%; box-sizing: border-box;
    padding: 10px 14px;
    display: flex; flex-direction: column; justify-content: center; gap: 6px; min-width: 0; overflow: hidden;
  }
  .left-pane.has-body {
    justify-content: flex-start;
  }
  .pill.split .left-pane {
    flex: 0 0 46%; width: auto; min-width: 220px; max-width: 400px;
    padding: 12px 14px;
    justify-content: space-between; gap: 8px;
    background: linear-gradient(160deg, rgba(30, 41, 59, 0.45) 0%, rgba(15, 23, 42, 0.28) 100%);
    border-right: 1px solid rgba(255, 255, 255, 0.08);
  }
  .right-pane {
    display: none; flex: 1 1 auto; min-width: 0; height: 100%; box-sizing: border-box;
    padding: 12px 14px; flex-direction: column; gap: 8px;
  }
  .pill.split .right-pane {
    display: flex;
  }
  .header {
    display: flex; align-items: center; gap: 6px; width: 100%; min-width: 0; flex-shrink: 0;
  }
  .pill.split .header { gap: 8px; }
  .right-header {
    display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%; min-width: 0; flex-shrink: 0;
  }
  .recent-context-label {
    font-size: 10.5px; font-weight: 600; color: rgba(148, 163, 184, 0.85);
    white-space: nowrap; flex-shrink: 0;
  }
  .logo { width: 24px; height: 24px; border-radius: 7px; flex-shrink: 0; object-fit: cover; }
  .dot { width: 8px; height: 8px; border-radius: 9999px; flex-shrink: 0; background: #f59e0b; }
  .dot.listening { background: #22d3ee; box-shadow: 0 0 8px rgba(34, 211, 238, 0.55); }
  .title { flex: 0 0 auto; max-width: 118px; min-width: 0; font-size: 12.5px; font-weight: 600; color: #f8fafc; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .pill.split .title { flex: 0 1 auto; max-width: none; }
  .session-pill {
    display: inline-flex; align-items: center; gap: 6px; min-width: 44px; max-width: 240px;
    padding: 3px 10px; border-radius: 9999px; background: rgba(30, 41, 59, 0.92);
    border: 1px solid rgba(148, 163, 184, 0.24); font-size: 11px; font-weight: 500; color: #e2e8f0;
    margin-left: auto; flex: 0 1 auto; overflow: hidden;
  }
  .pill.split .right-header .session-pill {
    margin-left: 0; min-width: 0; flex-shrink: 1;
  }
  .session-pill.empty { opacity: 0.7; }
  .session-dot { width: 6px; height: 6px; border-radius: 9999px; flex-shrink: 0; background: #94a3b8; }
  .session-dot.running { background: #22d3ee; }
  .session-dot.waiting { background: #f59e0b; }
  .session-dot.error { background: #ef4444; }
  .session-dot.idle { background: #34d399; }
  .session-dot.stopped { background: #64748b; }
  .session-text { min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .context {
    display: none; flex-direction: column; gap: 5px; width: 100%; box-sizing: border-box;
    padding: 4px 0 2px; border: none; background: transparent;
    overflow-y: auto; scrollbar-width: none; flex: 1 1 auto; min-height: 0;
    -webkit-mask-image: linear-gradient(to bottom, rgba(0, 0, 0, 0.32) 0%, #000000 18%, #000000 100%);
    mask-image: linear-gradient(to bottom, rgba(0, 0, 0, 0.32) 0%, #000000 18%, #000000 100%);
  }
  .context.visible { display: flex; }
  .left-pane .context { flex: 0 1 auto; padding: 2px 2px; }
  .context::-webkit-scrollbar { display: none; }
  .ctx-row { font-size: 11.5px; line-height: 16px; color: #cbd5e1; overflow-wrap: anywhere; word-break: break-word; }
  .ctx-row.collapsed {
    display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
  }
  .ctx-role { font-weight: 600; margin-right: 4px; }
  .ctx-role.assistant { color: #6ee7b7; }
  .ctx-role.user { color: #93c5fd; }
  .live-box {
    display: flex; flex-direction: column; align-items: stretch; gap: 6px; width: 100%; box-sizing: border-box;
    padding: 8px 10px; border-radius: 12px;
    background: rgba(15, 23, 42, 0.70);
    border: 1px solid rgba(34, 211, 238, 0.36);
    flex: 1 1 auto; min-height: 0; overflow: hidden;
  }
  .live-box.hidden { display: none; }
  .text {
    font-size: 14.5px; line-height: 20px; font-weight: 500; color: #f8fafc;
    white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word;
    overflow-y: auto; scrollbar-width: none; width: 100%; flex: 1 1 auto; min-height: 0;
  }
  .text::-webkit-scrollbar { display: none; }
  .caret {
    display: inline-block; width: 2px; height: 15px; border-radius: 1px;
    background: #22d3ee; box-shadow: 0 0 8px rgba(34, 211, 238, 0.7);
    margin-left: 3px; vertical-align: -2px; flex-shrink: 0;
  }
  .footer {
    display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px;
    font-size: 10.5px; line-height: 14px; color: #94a3b8;
    min-width: 0; flex-shrink: 0;
  }
  .left-pane.has-body .footer { margin-top: auto; }
  .footer:empty { display: none; }
  .hint-item { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; }
  .kbd {
    display: inline-flex; align-items: center; padding: 1px 6px; border-radius: 5px;
    background: rgba(255, 255, 255, 0.08); border: 1px solid rgba(255, 255, 255, 0.14);
    font-family: ui-monospace, "Cascadia Mono", Consolas, monospace;
    font-size: 10px; font-weight: 600; color: #e2e8f0; line-height: 14px;
  }
  .hint-lbl { font-size: 10.5px; font-weight: 600; color: #94a3b8; }
  .bars { display: flex; align-items: center; gap: 2px; height: 22px; flex-shrink: 0; margin-left: auto; }
  .bars.hidden { display: none; }
  .pill.narrow-bars .bar:nth-child(n+11) { display: none; }
  .bar { width: 3px; height: 4px; border-radius: 9999px; background: linear-gradient(180deg, #34d399 0%, #22d3ee 100%); opacity: 0.6; transition: height 60ms ease-out; }
</style>
</head>
<body>
  <div id="pill" class="pill">
    <div id="left-pane" class="left-pane">
      <div id="left-header" class="header">
        <img class="logo" src="${imgUrl}" alt="" />
        <span id="dot" class="dot"></span>
        <div id="title" class="title"></div>
        <div id="session-pill" class="session-pill empty">
          <span id="session-dot" class="session-dot"></span>
          <span id="session-text" class="session-text"></span>
        </div>
        <div id="bars" class="bars"></div>
      </div>
      <div id="live-box" class="live-box hidden">
        <div id="text" class="text"></div>
      </div>
      <div id="footer" class="footer"></div>
    </div>
    <div id="right-pane" class="right-pane">
      <div id="right-header" class="right-header">
        <span id="recent-context-label" class="recent-context-label"></span>
      </div>
      <div id="context" class="context"></div>
    </div>
  </div>
  <script>
    const BAR_COUNT = ${WIN_OVERLAY_BAR_COUNT};
    const barsEl = document.getElementById('bars');
    const history = new Array(BAR_COUNT).fill(0);
    for (let i = 0; i < BAR_COUNT; i++) {
      const b = document.createElement('span');
      b.className = 'bar';
      barsEl.appendChild(b);
    }
    let tick = 0;
    window.__imcodesWinVoiceOverlayUpdate = function(payload) {
      if (!payload || typeof payload !== 'object') return;
      const pill = document.getElementById('pill');
      const leftPane = document.getElementById('left-pane');
      const rightPane = document.getElementById('right-pane');
      const leftHeader = document.getElementById('left-header');
      const rightHeader = document.getElementById('right-header');
      const recentCtxLabel = document.getElementById('recent-context-label');
      const dot = document.getElementById('dot');
      const title = document.getElementById('title');
      const sessionPill = document.getElementById('session-pill');
      const sessionDot = document.getElementById('session-dot');
      const sessionText = document.getElementById('session-text');
      const contextEl = document.getElementById('context');
      const liveBox = document.getElementById('live-box');
      const text = document.getElementById('text');
      const footer = document.getElementById('footer');

      dot.className = payload.state === 'listening' ? 'dot listening' : 'dot';
      title.textContent = typeof payload.title === 'string' ? payload.title : '';
      recentCtxLabel.textContent = typeof payload.recentContextLabel === 'string' ? payload.recentContextLabel : '';

      const active = payload.activeSession && typeof payload.activeSession === 'object' ? payload.activeSession : null;
      if (active && typeof active.label === 'string' && active.label) {
        sessionPill.className = 'session-pill';
        sessionDot.className = 'session-dot ' + (typeof active.state === 'string' ? active.state : 'idle');
        sessionText.textContent = active.stateLabel ? (active.label + ' · ' + active.stateLabel) : active.label;
      } else {
        sessionPill.className = 'session-pill empty';
        sessionDot.className = 'session-dot stopped';
        sessionText.textContent = typeof payload.noSessionLabel === 'string' ? payload.noSessionLabel : '';
      }

      const msgs = Array.isArray(payload.recentMessages) ? payload.recentMessages : [];
      const expanded = payload.previewExpanded === true;
      contextEl.innerHTML = '';
      let shown = [];
      if (active && msgs.length > 0) {
        if (expanded) {
          shown = msgs.filter(function(m) { return Boolean(m && m.text); });
        } else {
          for (let i = msgs.length - 1; i >= 0; i--) {
            if (msgs[i] && msgs[i].role === 'assistant' && msgs[i].text) {
              shown = [msgs[i]];
              break;
            }
          }
        }
      }
      const hasContext = shown.length > 0;
      const overlayWidth = typeof payload.overlayWidth === 'number' ? payload.overlayWidth : ${WIN_OVERLAY_SPLIT_MIN_AVAIL_WIDTH};
      const isSplit = hasContext && overlayWidth >= ${WIN_OVERLAY_SPLIT_MIN_AVAIL_WIDTH};
      const isNarrowBars = !isSplit && overlayWidth <= 360;
      const nextText = typeof payload.text === 'string' ? payload.text : '';
      const hasBody = !isSplit && (nextText.length > 0 || hasContext);
      pill.className = isSplit ? 'pill split' : (isNarrowBars ? 'pill narrow-bars' : 'pill');
      leftPane.className = hasBody ? 'left-pane has-body' : 'left-pane';
      if (isSplit) {
        rightHeader.insertBefore(sessionPill, recentCtxLabel);
        if (contextEl.parentElement !== rightPane) {
          rightPane.appendChild(contextEl);
        }
      } else {
        leftHeader.insertBefore(sessionPill, barsEl);
        if (contextEl.parentElement !== leftPane || contextEl.nextElementSibling !== liveBox) {
          leftPane.insertBefore(contextEl, liveBox);
        }
      }
      if (hasContext) {
        for (const msg of shown) {
          const row = document.createElement('div');
          row.className = expanded ? 'ctx-row' : 'ctx-row collapsed';
          const roleLabel = typeof msg.roleLabel === 'string' ? msg.roleLabel.trim() : '';
          if (roleLabel) {
            const role = document.createElement('span');
            role.className = 'ctx-role ' + (msg.role === 'user' ? 'user' : 'assistant');
            role.textContent = roleLabel + ':';
            row.appendChild(role);
          }
          const body = document.createElement('span');
          body.textContent = String(msg.text);
          row.appendChild(body);
          contextEl.appendChild(row);
        }
        contextEl.className = 'context visible';
        contextEl.style.maxHeight = (typeof payload.contextMaxHeight === 'number' && payload.contextMaxHeight > 0 ? payload.contextMaxHeight : 160) + 'px';
      } else {
        contextEl.className = 'context';
        contextEl.style.maxHeight = '';
      }

      text.textContent = nextText;
      if (payload.state === 'listening' && (isSplit || nextText.length > 0)) {
        const caret = document.createElement('span');
        caret.className = 'caret';
        text.appendChild(caret);
      }
      if (nextText.length > 0 || isSplit) {
        liveBox.className = 'live-box';
      } else {
        liveBox.className = 'live-box hidden';
      }
      if (typeof payload.textMaxHeight === 'number' && payload.textMaxHeight > 0) {
        text.style.maxHeight = payload.textMaxHeight + 'px';
      } else {
        text.style.maxHeight = '';
      }

      footer.innerHTML = '';
      if (Array.isArray(payload.hintItems) && payload.hintItems.length > 0) {
        for (const item of payload.hintItems) {
          if (!item || typeof item.key !== 'string' || typeof item.label !== 'string') continue;
          const wrap = document.createElement('span');
          wrap.className = 'hint-item';
          const kbd = document.createElement('kbd');
          kbd.className = 'kbd';
          kbd.textContent = item.key;
          const lbl = document.createElement('span');
          lbl.className = 'hint-lbl';
          lbl.textContent = item.label;
          wrap.appendChild(kbd);
          wrap.appendChild(lbl);
          footer.appendChild(wrap);
        }
      } else {
        footer.textContent = typeof payload.hintText === 'string' ? payload.hintText : '';
      }
      if (hasContext) {
        contextEl.scrollTop = contextEl.scrollHeight;
      }
      if (nextText) {
        text.scrollTop = text.scrollHeight;
      }
      barsEl.className = payload.state === 'listening' ? 'bars' : 'bars hidden';
      const level = payload.state === 'listening' ? Math.max(0, Math.min(1, Number(payload.level) || 0)) : 0;
      history.shift();
      history.push(level);
      tick += 1;
      const nodes = barsEl.children;
      for (let i = 0; i < nodes.length; i++) {
        const sample = history[i] || 0;
        const env = 1 - Math.abs(i - (BAR_COUNT - 1) / 2) / ((BAR_COUNT - 1) / 2) * 0.25;
        const jitter = sample > 0.01 ? (0.85 + 0.15 * Math.sin((tick + i) * 0.9)) : 1;
        const h = Math.round(4 + Math.min(1, sample * env * jitter) * 22);
        nodes[i].style.height = h + 'px';
        nodes[i].style.opacity = sample > 0.02 ? '1' : '0.45';
      }
    };
  </script>
</body>
</html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

function defaultRunPasteHelper(binPath: string, args: string[], stdinText: string): Promise<string> {
  return new Promise((resolveOut, rejectOut) => {
    const child = execFile(binPath, args, { encoding: 'utf8', timeout: 10_000 }, (err, stdout) => {
      if (err) {
        if (stdout && stdout.trim()) {
          resolveOut(stdout);
          return;
        }
        rejectOut(err);
        return;
      }
      resolveOut(stdout);
    });
    guardChildStdin(child.stdin);
    safeWriteChildStdin(child.stdin, stdinText, { end: true });
  });
}

function clampLevel(raw: unknown): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return 0;
  if (num >= 1) return 1;
  return num;
}

const DISALLOWED_FOREGROUND_VOICE_MODIFIERS = new Set([
  'shift',
  'control',
  'ctrl',
  'alt',
  'option',
  'meta',
  'cmd',
  'command',
  'super',
  'altgr',
  'altgraph',
]);

type DictationPhase = 'idle' | 'starting' | 'listening' | 'draining' | 'pasting' | 'sending';
type PendingStartCompletion =
  | { kind: 'paste'; enterOnPaste: boolean }
  | { kind: 'send_active'; targetSnapshot: GlobalVoiceActiveTarget | null; hadActiveTarget: boolean };

/**
 * Manage system-wide Double-Tap Shift hotkey detection (macOS NSEvent monitor / Windows WH_KEYBOARD_LL),
 * non-activating floating overlay (macOS NSPanel / Windows transparent BrowserWindow with IM.codes robot logo),
 * dictation lifecycle, and direct Unicode pasting into foreground applications.
 */
export function createPcAppGlobalVoice(deps: PcAppGlobalVoiceDeps): PcAppGlobalVoiceController {
  const isSupportedPlatform = deps.platform === 'darwin' || deps.platform === 'win32';
  const helperErrorLogger = createRateLimitedHelperErrorLogger(
    (message) => deps.log?.(message),
    deps.platform,
  );
  const store = new PcAppGlobalVoiceStore(deps.userDataDir);
  const stored = store.load();
  let enabled = isSupportedPlatform ? (stored ?? true) : false;
  let disposed = false;
  let started = false;

  let hotkeyProc: ChildProcess | null = null;
  let hotkeyProcEpoch = 0;
  let hotkeyStdoutBuffer = '';
  let hotkeyStdoutDecoder = new StringDecoder('utf8');
  let hotkeyRestartTimer: ReturnType<typeof setTimeout> | null = null;

  let overlayProc: ChildProcess | null = null;
  let winOverlayWin: GlobalVoiceOverlayWindowLike | null = null;
  let pendingWinOverlayState: Record<string, unknown> | null = null;
  let lastWinOverlayBounds: { x?: number; y?: number; width: number; height: number } | null = null;
  let lastNotifiedWinOverlayBounds: GlobalVoiceOverlayWorkArea | null = null;

  let phase: DictationPhase = 'idle';
  let cancelRequestedDuringStart = false;
  let startCallSettled = false;
  let showingModelLoading = false;
  let activeBackend: 'local' | 'remote' = 'local';
  let activeRemoteSessionId: string | null = null;
  let pendingStartCompletion: PendingStartCompletion | null = null;
  let pendingEnterOnPaste = false;
  let latestText = '';
  let finalText: string | null = null;
  let latestLevel = 0;
  let lastLevelSentAt = 0;
  let pendingDrainError: { code: string; message?: string } | null = null;
  let activeSessionId = 0;
  let activeTarget: GlobalVoiceActiveTarget | null = null;
  let previewExpanded = false;
  let previewExpandedBeforeFirstTab = false;
  let lastTabPressAt = 0;
  let lastSyncedDictationActive: boolean | null = null;

  const currentNow = (): number => (deps.now ? deps.now() : Date.now());
  const resolveLocale = (): PcAppLocale => normalizePcAppLocale(deps.getLocale());

  const spawnHelper = (binPath: string, args: string[]): ChildProcess => {
    const proc = (deps.spawnHelper ?? ((p, a) => spawn(p, a, { stdio: ['pipe', 'pipe', 'pipe'] })))(binPath, args);
    guardChildStdin(proc.stdin);
    return proc;
  };

  const resolveIconPath = (): string | null => {
    if (deps.iconPath !== undefined) {
      if (deps.iconPath === null) return null;
      return isAsarArchivePath(deps.iconPath)
        ? resolveGlobalVoiceOverlayIconPath({ platform: deps.platform, resourcesPath: deps.resourcesPath })
        : deps.iconPath;
    }
    return resolveGlobalVoiceOverlayIconPath({ platform: deps.platform, resourcesPath: deps.resourcesPath });
  };

  const clearHotkeyRestartTimer = (): void => {
    if (hotkeyRestartTimer !== null) {
      clearTimeout(hotkeyRestartTimer);
      hotkeyRestartTimer = null;
    }
  };

  const terminateChild = (proc: ChildProcess | null): void => {
    if (!proc) return;
    safeEndChildStdin(proc.stdin);
    try {
      proc.kill('SIGTERM');
    } catch {
      // Already exited.
    }
  };

  const isHotkeyCaptureActive = (): boolean =>
    !disposed
    && enabled
    && (phase === 'starting' || phase === 'listening')
    && !cancelRequestedDuringStart
    && pendingStartCompletion === null;

  const syncHotkeyDictationState = (force = false): void => {
    const next = isHotkeyCaptureActive();
    if (!force && lastSyncedDictationActive === next) return;
    if (!hotkeyProc?.stdin) return;
    lastSyncedDictationActive = next;
    safeWriteChildStdin(hotkeyProc.stdin, `${JSON.stringify({ cmd: 'dictation_state', active: next })}\n`);
  };

  const getOverlayLayoutOptions = (): WinOverlayLayoutOptions => {
    const locale = resolveLocale();
    return {
      hasFooterHint: true,
      previewExpanded,
      recentMessages: activeTarget ? activeTarget.recentMessages : [],
      hasActiveSession: Boolean(activeTarget),
      locale,
      hintItems: buildVoiceHudHintItems(locale, Boolean(activeTarget), previewExpanded),
    };
  };

  const computeWinOverlayBounds = (text = ''): WinOverlayLayoutBounds =>
    computeWinOverlayLayout(text, deps.getOverlayWorkArea?.(), getOverlayLayoutOptions());

  const pushWinOverlayPayload = (win: GlobalVoiceOverlayWindowLike, payload: Record<string, unknown>): void => {
    pendingWinOverlayState = payload;
    if (win.isDestroyed?.()) return;
    if (win.webContents.isLoading?.()) return;
    const script = `window.__imcodesWinVoiceOverlayUpdate && window.__imcodesWinVoiceOverlayUpdate(${JSON.stringify(payload)});`;
    void win.webContents.executeJavaScript?.(script, true)?.catch(() => {});
  };

  const ensureWinOverlayWindow = (initialBounds?: WinOverlayLayoutBounds): GlobalVoiceOverlayWindowLike | null => {
    if (disposed || !enabled || deps.platform !== 'win32') return null;
    if (!deps.createOverlayWindow) return null;
    if (winOverlayWin && !winOverlayWin.isDestroyed?.()) return winOverlayWin;

    const bounds = initialBounds ?? computeWinOverlayBounds('');
    const win = deps.createOverlayWindow({
      width: bounds.width,
      height: bounds.height,
      ...(bounds.x !== undefined ? { x: bounds.x } : {}),
      ...(bounds.y !== undefined ? { y: bounds.y } : {}),
      frame: false,
      transparent: true,
      focusable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      closable: false,
      hasShadow: false,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    if (!win) return null;
    winOverlayWin = win;
    lastWinOverlayBounds = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
    lastNotifiedWinOverlayBounds = null;
    win.setAlwaysOnTop?.(true, 'screen-saver');
    win.setIgnoreMouseEvents?.(true, { forward: true });
    win.webContents.once?.('did-finish-load', () => {
      if (pendingWinOverlayState && winOverlayWin === win && !win.isDestroyed?.()) {
        pushWinOverlayPayload(win, pendingWinOverlayState);
      }
    });
    const iconPath = resolveIconPath();
    void Promise.resolve(win.loadURL(buildWinOverlayDataUri(iconPath))).catch(() => {});
    return win;
  };

  const destroyWinOverlayWindow = (): void => {
    const win = winOverlayWin;
    const hadBounds = lastNotifiedWinOverlayBounds !== null || lastWinOverlayBounds !== null;
    winOverlayWin = null;
    pendingWinOverlayState = null;
    lastWinOverlayBounds = null;
    lastNotifiedWinOverlayBounds = null;
    if (hadBounds) {
      deps.onWinOverlayBoundsChanged?.(null);
    }
    if (!win || win.isDestroyed?.()) return;
    try {
      win.hide?.();
      if (win.destroy) {
        win.destroy();
      } else {
        win.close?.();
      }
    } catch {
      // Ignore already-destroyed overlay window.
    }
  };

  const ensureOverlayProcess = (): ChildProcess | null => {
    if (disposed || !enabled || deps.platform !== 'darwin') return null;
    if (overlayProc) return overlayProc;
    const bin = deps.getSpeechHelperPath();
    if (!bin) return null;
    const iconPath = resolveIconPath();
    const args = ['overlay'];
    if (iconPath) {
      args.push('--icon', iconPath);
    }
    try {
      const proc = spawnHelper(bin, args);
      overlayProc = proc;
      proc.once('exit', () => {
        if (overlayProc === proc) {
          overlayProc = null;
        }
      });
      proc.once('error', () => {
        if (overlayProc === proc) {
          overlayProc = null;
        }
      });
      return proc;
    } catch {
      return null;
    }
  };

  const sendOverlayCommand = (payload: Record<string, unknown>): void => {
    if (deps.platform === 'win32') {
      if (payload.cmd === 'hide') {
        const hadNotified = lastNotifiedWinOverlayBounds !== null || lastWinOverlayBounds !== null;
        pendingWinOverlayState = null;
        lastWinOverlayBounds = null;
        lastNotifiedWinOverlayBounds = null;
        if (winOverlayWin && !winOverlayWin.isDestroyed?.()) {
          winOverlayWin.hide?.();
        }
        if (hadNotified) {
          deps.onWinOverlayBoundsChanged?.(null);
        }
        return;
      }
      const overlayText = typeof payload.text === 'string' ? payload.text : '';
      const bounds = computeWinOverlayBounds(overlayText);
      const win = ensureWinOverlayWindow(bounds);
      if (!win) return;
      const boundsChanged =
        bounds.x !== undefined
        && bounds.y !== undefined
        && (
          !lastWinOverlayBounds
          || lastWinOverlayBounds.x !== bounds.x
          || lastWinOverlayBounds.y !== bounds.y
          || lastWinOverlayBounds.width !== bounds.width
          || lastWinOverlayBounds.height !== bounds.height
        );
      if (boundsChanged && bounds.x !== undefined && bounds.y !== undefined) {
        const nextRect = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
        lastWinOverlayBounds = nextRect;
        win.setBounds?.(nextRect);
      }
      win.setAlwaysOnTop?.(true, 'screen-saver');
      win.setIgnoreMouseEvents?.(true, { forward: true });
      win.showInactive?.();
      if (
        bounds.x !== undefined
        && bounds.y !== undefined
        && (
          !lastNotifiedWinOverlayBounds
          || lastNotifiedWinOverlayBounds.x !== bounds.x
          || lastNotifiedWinOverlayBounds.y !== bounds.y
          || lastNotifiedWinOverlayBounds.width !== bounds.width
          || lastNotifiedWinOverlayBounds.height !== bounds.height
        )
      ) {
        const notifiedRect: GlobalVoiceOverlayWorkArea = {
          x: bounds.x,
          y: bounds.y,
          width: bounds.width,
          height: bounds.height,
        };
        lastNotifiedWinOverlayBounds = notifiedRect;
        deps.onWinOverlayBoundsChanged?.(notifiedRect);
      }
      pushWinOverlayPayload(win, {
        ...payload,
        overlayWidth: bounds.width,
        textMaxHeight: bounds.textMaxHeight,
        contextMaxHeight: bounds.contextMaxHeight,
      });
      return;
    }

    if (payload.cmd === 'hide' && !overlayProc) return;
    const proc = payload.cmd === 'hide' ? overlayProc : ensureOverlayProcess();
    if (!proc) return;
    if (proc.stdin && !safeWriteChildStdin(proc.stdin, `${JSON.stringify(payload)}\n`)) {
      if (overlayProc === proc) {
        overlayProc = null;
      }
    }
  };

  const showOverlay = (state: 'loading' | 'listening' | 'draining', text = '', level = 0, titleOverrideKey?: 'voiceHud.sending' | 'voiceHud.starting'): void => {
    const locale = resolveLocale();
    const titleKey = titleOverrideKey ?? (
      state === 'loading'
        ? 'voiceHud.loading'
        : state === 'draining'
          ? 'voiceHud.finishing'
          : 'voiceHud.listening'
    );
    const iconPath = resolveIconPath();
    const userRoleLabel = tPcApp(locale, 'voiceHud.role.user');
    const assistantRoleLabel = tPcApp(locale, 'voiceHud.role.assistant');
    const recentMessages = activeTarget
      ? activeTarget.recentMessages.map((msg) => ({
          role: msg.role,
          roleLabel: msg.role === 'user' ? userRoleLabel : assistantRoleLabel,
          text: msg.text,
        }))
      : [];
    const hintKey = activeTarget
      ? (previewExpanded ? 'voiceHud.hint.withTargetExpanded' : 'voiceHud.hint.withTargetCollapsed')
      : 'voiceHud.hint.noTarget';
    const activeSessionPayload = activeTarget
      ? {
          label: activeTarget.label,
          state: activeTarget.state,
          stateLabel: tPcApp(locale, `voiceHud.sessionState.${activeTarget.state}`),
          isSub: activeTarget.isSub,
        }
      : null;

    sendOverlayCommand({
      cmd: 'show',
      state,
      title: tPcApp(locale, titleKey),
      text,
      level,
      ...(iconPath ? { iconPath } : {}),
      activeSession: activeSessionPayload,
      noSessionLabel: tPcApp(locale, 'voiceHud.noActiveSession'),
      previewExpanded,
      recentMessages,
      recentContextLabel: tPcApp(locale, 'voiceHud.recentContext'),
      hintText: tPcApp(locale, hintKey),
      hintItems: buildVoiceHudHintItems(locale, Boolean(activeTarget), previewExpanded),
    });
  };

  const renderCurrentOverlay = (): void => {
    if (phase === 'starting') {
      showOverlay('loading', '', 0, showingModelLoading ? undefined : 'voiceHud.starting');
    } else if (phase === 'listening') {
      showOverlay('listening', latestText, latestLevel);
    } else if (phase === 'draining') {
      showOverlay('draining', latestText, 0);
    }
  };

  const hideOverlay = (): void => {
    sendOverlayCommand({ cmd: 'hide' });
  };

  const isMainWindowFocused = (): boolean => {
    try {
      const win = deps.getMainWindow();
      return Boolean(win && !win.isDestroyed?.() && win.isFocused?.() === true);
    } catch {
      return false;
    }
  };

  const pasteRecognizedText = async (text: string, sendEnter = false): Promise<void> => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const bin = deps.getSpeechHelperPath();
    if (!bin) return;
    const runPaste = deps.runPasteHelper ?? defaultRunPasteHelper;
    const startedAt = currentNow();
    const formatMeta = (): string =>
      `len=${trimmed.length} enter=${sendEnter ? 1 : 0} elapsedMs=${Math.max(0, currentNow() - startedAt)}`;
    try {
      const pasteArgs = sendEnter ? ['paste', '--stdin', '--enter'] : ['paste', '--stdin'];
      const stdout = await runPaste(bin, pasteArgs, trimmed);
      const line = stdout.trim().split('\n').pop() ?? '';
      if (line) {
        try {
          const parsed = JSON.parse(line) as { type?: string; code?: string; message?: string };
          if (parsed.type === 'error' && parsed.code) {
            deps.log?.(`global-voice paste error code=${parsed.code} ${formatMeta()}`);
            if (parsed.code === 'accessibility_denied') {
              deps.onAccessibilityDenied?.(trimmed);
            } else if (parsed.code === 'uipi_elevated_target') {
              if (deps.onUipiDenied) {
                deps.onUipiDenied(trimmed);
              } else {
                deps.onAccessibilityDenied?.(trimmed);
              }
            }
            deps.onError?.(parsed.code, parsed.message);
            return;
          }
          if (parsed.type === 'ok') {
            deps.log?.(`global-voice paste ok ${formatMeta()}`);
            return;
          }
        } catch {
          // Fall through to log non-JSON paste output.
        }
      }
      deps.log?.(`global-voice paste unexpected_output ${formatMeta()}`);
    } catch (err) {
      deps.log?.(`global-voice paste failed code=paste_failed ${formatMeta()}`);
      deps.onError?.('paste_failed', err instanceof Error ? err.message : String(err));
    }
  };

  const extractNonEmptyDictationText = (): string => {
    const trimmedFinal = finalText?.trim() ?? '';
    return trimmedFinal || latestText.trim();
  };

  const emitSendActiveFallbackOnce = (
    text: string,
    targetSnapshot: GlobalVoiceActiveTarget | null,
    hadActiveTarget: boolean,
    errorDetail?: string,
  ): void => {
    if (!hadActiveTarget || !targetSnapshot) {
      deps.log?.(`global-voice send_active fallback reason=${errorDetail ?? 'no_active_session'} len=${text.length}`);
      if (errorDetail === 'target_changed') {
        deps.onSendToActiveFallback?.(text, 'no_active_session', undefined, errorDetail);
      } else {
        deps.onSendToActiveFallback?.(text, 'no_active_session');
      }
      return;
    }
    const sessionLabel = targetSnapshot.label || targetSnapshot.sessionName;
    deps.log?.(
      `global-voice send_active fallback reason=send_failed len=${text.length} err=${errorDetail ?? 'unknown'}`,
    );
    deps.onSendToActiveFallback?.(text, 'send_failed', sessionLabel, errorDetail);
  };

  const resetActiveDictationState = (): void => {
    phase = 'idle';
    cancelRequestedDuringStart = false;
    startCallSettled = false;
    showingModelLoading = false;
    activeBackend = 'local';
    activeRemoteSessionId = null;
    pendingStartCompletion = null;
    pendingEnterOnPaste = false;
    pendingDrainError = null;
    latestText = '';
    finalText = null;
    latestLevel = 0;
    lastLevelSentAt = 0;
    previewExpanded = false;
    previewExpandedBeforeFirstTab = false;
    lastTabPressAt = 0;
    syncHotkeyDictationState();
  };

  const stopBackend = async (
    backend: 'local' | 'remote',
    remoteSessionId: string | null,
    options?: { abort?: boolean },
  ): Promise<void> => {
    if (backend === 'remote' && remoteSessionId && deps.remoteDictation) {
      await deps.remoteDictation.stop({ sessionId: remoteSessionId, ...(options?.abort ? { abort: true } : {}) });
      return;
    }
    await deps.voice.stopListening(options);
  };

  const finishAndPasteCurrent = async (sessionId: number, sendEnterOverride?: boolean): Promise<void> => {
    if (sessionId !== activeSessionId || (phase !== 'listening' && phase !== 'starting')) return;
    const shouldSendEnter = sendEnterOverride ?? pendingEnterOnPaste;
    const backend = activeBackend;
    const remoteSessionId = activeRemoteSessionId;
    phase = 'draining';
    syncHotkeyDictationState();
    showOverlay('draining', latestText, 0);
    try {
      try {
        await stopBackend(backend, remoteSessionId);
      } catch (err) {
        if (sessionId === activeSessionId) {
          hideOverlay();
          deps.onError?.('stop_failed', err instanceof Error ? err.message : String(err));
        }
        return;
      }
      if (sessionId !== activeSessionId) return;
      hideOverlay();

      const textToPaste = extractNonEmptyDictationText();
      if (textToPaste && !disposed && enabled) {
        phase = 'pasting';
        await pasteRecognizedText(textToPaste, shouldSendEnter);
      } else if (pendingDrainError) {
        deps.onError?.(pendingDrainError.code, pendingDrainError.message);
      }
    } finally {
      if (sessionId === activeSessionId) {
        resetActiveDictationState();
      }
    }
  };

  const finishAndSendToActive = async (
    sessionId: number,
    targetSnapshotArg?: GlobalVoiceActiveTarget | null,
    hadActiveTargetArg?: boolean,
  ): Promise<void> => {
    if (sessionId !== activeSessionId || (phase !== 'listening' && phase !== 'starting')) return;
    const targetSnapshot = targetSnapshotArg !== undefined ? targetSnapshotArg : activeTarget;
    const hadActiveTarget = hadActiveTargetArg !== undefined ? hadActiveTargetArg : Boolean(targetSnapshot);
    const backend = activeBackend;
    const remoteSessionId = activeRemoteSessionId;
    phase = 'draining';
    syncHotkeyDictationState();
    showOverlay('draining', latestText, 0, 'voiceHud.sending');
    let stopErrorMsg: string | null = null;
    try {
      try {
        await stopBackend(backend, remoteSessionId);
      } catch (err) {
        stopErrorMsg = err instanceof Error ? err.message : String(err);
      }
      if (sessionId !== activeSessionId) return;
      hideOverlay();

      const textToSend = extractNonEmptyDictationText();
      const helperError = pendingDrainError;
      const effectiveFailure = stopErrorMsg ?? helperError?.message ?? helperError?.code ?? null;

      if (effectiveFailure !== null) {
        if (textToSend && !disposed && enabled) {
          emitSendActiveFallbackOnce(textToSend, targetSnapshot, hadActiveTarget, effectiveFailure);
        } else if (stopErrorMsg !== null) {
          deps.onError?.('stop_failed', stopErrorMsg);
        } else if (helperError) {
          deps.onError?.(helperError.code, helperError.message);
        }
        return;
      }

      if (textToSend && !disposed && enabled) {
        if (!hadActiveTarget || !targetSnapshot || !deps.sendToActiveSession) {
          emitSendActiveFallbackOnce(textToSend, null, false);
        } else if (!isSameGlobalVoiceTargetIdentity(targetSnapshot, activeTarget)) {
          // Target switched server/relay/account/session (or cleared) while draining:
          // refuse to send the old dictation into a different session.
          deps.log?.(
            `global-voice send_active aborted reason=target_changed from=${targetSnapshot.serverId}/${targetSnapshot.sessionName} to=${activeTarget ? `${activeTarget.serverId}/${activeTarget.sessionName}` : 'none'}`,
          );
          emitSendActiveFallbackOnce(textToSend, null, false, 'target_changed');
        } else {
          phase = 'sending';
          try {
            const result = await deps.sendToActiveSession({
              requestId: randomUUID(),
              text: textToSend,
              target: targetSnapshot,
            });
            if (result.ok) {
              const sessionLabel = result.sessionLabel?.trim() || targetSnapshot.label || targetSnapshot.sessionName || '';
              deps.log?.(`global-voice send_active ok len=${textToSend.length} session=${sessionLabel || 'unknown'}`);
              deps.onSendToActiveSuccess?.(textToSend, sessionLabel);
            } else if (result.error === 'no_active_session') {
              emitSendActiveFallbackOnce(textToSend, null, false, result.error);
            } else {
              const resolvedLabel = result.sessionLabel?.trim() || targetSnapshot.label || targetSnapshot.sessionName;
              emitSendActiveFallbackOnce(
                textToSend,
                { ...targetSnapshot, label: resolvedLabel },
                true,
                result.error,
              );
            }
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            emitSendActiveFallbackOnce(textToSend, targetSnapshot, true, errMsg);
          }
        }
      } else if (helperError) {
        deps.onError?.(helperError.code, helperError.message);
      }
    } finally {
      if (sessionId === activeSessionId) {
        resetActiveDictationState();
      }
    }
  };

  const consumePendingStartCompletion = async (sessionId: number): Promise<void> => {
    if (sessionId !== activeSessionId || !pendingStartCompletion) return;
    const action = pendingStartCompletion;
    pendingStartCompletion = null;
    if (action.kind === 'send_active') {
      await finishAndSendToActive(sessionId, action.targetSnapshot, action.hadActiveTarget);
    } else {
      await finishAndPasteCurrent(sessionId, action.enterOnPaste);
    }
  };

  const cancelCurrentDictation = async (): Promise<void> => {
    if (phase === 'idle') return;
    const backend = activeBackend;
    const remoteSessionId = activeRemoteSessionId;
    activeSessionId += 1;
    cancelRequestedDuringStart = true;
    pendingStartCompletion = null;
    hideOverlay();
    resetActiveDictationState();
    try {
      await stopBackend(backend, remoteSessionId, { abort: true });
    } catch {
      // Ignore abort failures on cancel.
    }
  };

  const makeSessionEventHandler = (sessionId: number, expectedBackend: 'local' | 'remote') => (ev: PcAppVoiceEvent): void => {
    if (sessionId !== activeSessionId || activeBackend !== expectedBackend) return;
    switch (ev.type) {
      case 'loading':
        showingModelLoading = true;
        if (phase === 'starting' && !pendingStartCompletion) {
          showOverlay('loading', '', 0);
        }
        return;
      case 'ready':
      case 'start':
        if (phase === 'starting' || phase === 'listening') {
          phase = 'listening';
          if (pendingStartCompletion && startCallSettled) {
            void consumePendingStartCompletion(sessionId);
            return;
          }
          if (!pendingStartCompletion) {
            showOverlay('listening', latestText, latestLevel);
          }
        }
        return;
      case 'level': {
        if (phase !== 'listening' || pendingStartCompletion) return;
        latestLevel = clampLevel(ev.value);
        const now = currentNow();
        if (lastLevelSentAt > 0 && now - lastLevelSentAt < GLOBAL_VOICE_LEVEL_MIN_INTERVAL_MS) {
          return;
        }
        lastLevelSentAt = now;
        showOverlay('listening', latestText, latestLevel);
        return;
      }
      case 'result': {
        const preserveExisting =
          (phase === 'draining' || pendingDrainError !== null || pendingStartCompletion !== null)
          && !ev.text.trim()
          && Boolean(extractNonEmptyDictationText());
        if (!preserveExisting) {
          latestText = ev.text;
          if (ev.isFinal) {
            finalText = ev.text;
          }
        }
        if ((phase === 'listening' || phase === 'draining') && !pendingStartCompletion && !pendingDrainError) {
          showOverlay(phase === 'draining' ? 'draining' : 'listening', latestText, phase === 'draining' ? 0 : latestLevel);
        }
        return;
      }
      case 'error':
        if (phase === 'draining' || pendingStartCompletion !== null) {
          if (!pendingDrainError) {
            pendingDrainError = { code: ev.code, message: ev.message };
          }
          syncHotkeyDictationState();
          return;
        }
        hideOverlay();
        resetActiveDictationState();
        deps.onError?.(ev.code, ev.message);
        return;
      case 'end':
        if ((phase === 'starting' && pendingStartCompletion === null) || phase === 'listening') {
          hideOverlay();
          resetActiveDictationState();
        }
        return;
    }
  };

  const startGlobalDictation = async (): Promise<void> => {
    if (disposed || !enabled || !isSupportedPlatform) return;
    if (phase !== 'idle') return;

    const sessionId = ++activeSessionId;
    phase = 'starting';
    cancelRequestedDuringStart = false;
    startCallSettled = false;
    pendingStartCompletion = null;
    pendingDrainError = null;
    latestText = '';
    finalText = null;
    latestLevel = 0;
    lastLevelSentAt = 0;
    previewExpanded = false;
    previewExpandedBeforeFirstTab = false;
    lastTabPressAt = 0;
    activeBackend = 'local';
    activeRemoteSessionId = null;
    syncHotkeyDictationState();

    const locale = resolveLocale();
    const preferredEngine = deps.remoteDictation?.getPreferredEngine();
    let res: { ok: boolean; error?: string; target?: 'mic' | 'speech' };

    if (preferredEngine?.mode === 'remote' && deps.remoteDictation) {
      const remoteSessionId = randomUUID();
      activeBackend = 'remote';
      activeRemoteSessionId = remoteSessionId;
      showingModelLoading = false;
      showOverlay('loading', '', 0, 'voiceHud.starting');

      let remoteRes: { ok: boolean; error?: string; fallbackLocal?: boolean };
      try {
        remoteRes = await deps.remoteDictation.start({
          sessionId: remoteSessionId,
          locale,
          onEvent: makeSessionEventHandler(sessionId, 'remote'),
        });
      } catch (err) {
        remoteRes = {
          ok: false,
          fallbackLocal: true,
          error: err instanceof Error ? err.message : String(err),
        };
      }

      if (sessionId !== activeSessionId) {
        if (remoteRes.ok) {
          try {
            await deps.remoteDictation.stop({ sessionId: remoteSessionId, abort: true });
          } catch {
            // ignore abort error
          }
        }
        return;
      }

      if (remoteRes.ok) {
        startCallSettled = true;
        if (cancelRequestedDuringStart || disposed || !enabled) {
          hideOverlay();
          resetActiveDictationState();
          try {
            await deps.remoteDictation.stop({ sessionId: remoteSessionId, abort: true });
          } catch {
            // ignore abort error
          }
          return;
        }
        if (pendingStartCompletion) {
          await consumePendingStartCompletion(sessionId);
        }
        return;
      }

      if (remoteRes.error === 'in_app_voice_active') {
        hideOverlay();
        resetActiveDictationState();
        return;
      }

      if (!remoteRes.fallbackLocal || cancelRequestedDuringStart || pendingStartCompletion !== null || disposed || !enabled) {
        finishFailedStartup(remoteRes.error ?? 'start_failed');
        return;
      }

      // Seamless fallback to local resident voice when main window/renderer is unavailable or unauthenticated.
      activeBackend = 'local';
      activeRemoteSessionId = null;
      deps.log?.(`global-voice remote start fallback_local reason=${remoteRes.error ?? 'unknown'}`);
    }

    showingModelLoading = deps.voice.isLocalModelReadySync?.() !== true;
    showOverlay('loading', '', 0, showingModelLoading ? undefined : 'voiceHud.starting');

    try {
      res = await deps.voice.startListening({
        locale,
        source: 'global',
        onEvent: makeSessionEventHandler(sessionId, 'local'),
      });
    } catch (err) {
      if (sessionId === activeSessionId) {
        finishFailedStartup('start_failed', err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (sessionId !== activeSessionId) return;
    startCallSettled = true;

    if (!res.ok) {
      finishFailedStartup(res.error ?? 'start_failed');
      return;
    }

    if (cancelRequestedDuringStart || disposed || !enabled) {
      hideOverlay();
      resetActiveDictationState();
      try {
        await deps.voice.stopListening({ abort: true });
      } catch {
        // Ignore stop errors during aborted startup.
      }
      return;
    }

    if (pendingStartCompletion) {
      await consumePendingStartCompletion(sessionId);
    }
  };

  const lockPendingStartCompletion = (completion: PendingStartCompletion): void => {
    if (pendingStartCompletion !== null) return;
    pendingStartCompletion = completion;
    syncHotkeyDictationState();
  };

  const finishFailedStartup = (errorCode: string, errorMessage?: string): void => {
    const pending: PendingStartCompletion | null = pendingStartCompletion;
    const textToPreserve = extractNonEmptyDictationText();
    hideOverlay();
    resetActiveDictationState();
    if (pending?.kind === 'send_active' && textToPreserve && !disposed && enabled) {
      emitSendActiveFallbackOnce(
        textToPreserve,
        pending.targetSnapshot,
        pending.hadActiveTarget,
        errorMessage ?? errorCode,
      );
      return;
    }
    if (errorMessage !== undefined) {
      deps.onError?.(errorCode, errorMessage);
    } else {
      deps.onError?.(errorCode);
    }
  };

  const toggleDictation = async (): Promise<void> => {
    if (disposed || !enabled || !isSupportedPlatform) return;
    if (phase === 'idle') {
      pendingEnterOnPaste = false;
      await startGlobalDictation();
      return;
    }
    if (phase === 'starting' && !startCallSettled) {
      lockPendingStartCompletion({ kind: 'paste', enterOnPaste: false });
      return;
    }
    if (phase === 'listening' || phase === 'starting') {
      if (pendingStartCompletion !== null) return;
      pendingEnterOnPaste = false;
      await finishAndPasteCurrent(activeSessionId, false);
    }
  };

  const handleHotkeyEvent = async (eventType: string): Promise<void> => {
    if (disposed || !enabled || !isSupportedPlatform) return;

    if (eventType === 'double_tap') {
      if (phase === 'idle') {
        if (isMainWindowFocused()) return;
        pendingEnterOnPaste = false;
        await startGlobalDictation();
        return;
      }
      if (pendingStartCompletion !== null) return;
      lastTabPressAt = 0;
      if (phase === 'starting' && !startCallSettled) {
        lockPendingStartCompletion({ kind: 'paste', enterOnPaste: true });
        return;
      }
      if (phase === 'listening' || phase === 'starting') {
        pendingEnterOnPaste = true;
        await finishAndPasteCurrent(activeSessionId, true);
      }
      return;
    }

    if (eventType === 'single_tap') {
      if (phase === 'idle' || pendingStartCompletion !== null) return;
      lastTabPressAt = 0;
      if (phase === 'starting' && !startCallSettled) {
        lockPendingStartCompletion({ kind: 'paste', enterOnPaste: false });
        return;
      }
      if (phase === 'listening' || phase === 'starting') {
        pendingEnterOnPaste = false;
        await finishAndPasteCurrent(activeSessionId, false);
      }
      return;
    }

    if (eventType === 'confirm_space') {
      if ((phase !== 'starting' && phase !== 'listening') || pendingStartCompletion !== null) return;
      lastTabPressAt = 0;
      pendingEnterOnPaste = false;
      if (phase === 'starting' && !startCallSettled) {
        lockPendingStartCompletion({ kind: 'paste', enterOnPaste: false });
        return;
      }
      await finishAndPasteCurrent(activeSessionId, false);
      return;
    }

    if (eventType === 'cancel_esc') {
      if (phase !== 'starting' && phase !== 'listening') return;
      await cancelCurrentDictation();
      return;
    }

    if (eventType === 'tab_press') {
      if ((phase !== 'starting' && phase !== 'listening') || pendingStartCompletion !== null) return;
      const now = currentNow();
      if (lastTabPressAt > 0 && now - lastTabPressAt <= GLOBAL_VOICE_TAB_DOUBLE_TAP_MS) {
        lastTabPressAt = 0;
        previewExpanded = previewExpandedBeforeFirstTab;
        const targetSnapshot = activeTarget;
        const hadActiveTarget = Boolean(targetSnapshot);
        if (phase === 'starting' && !startCallSettled) {
          lockPendingStartCompletion({ kind: 'send_active', targetSnapshot, hadActiveTarget });
          return;
        }
        await finishAndSendToActive(activeSessionId, targetSnapshot, hadActiveTarget);
        return;
      }
      previewExpandedBeforeFirstTab = previewExpanded;
      lastTabPressAt = now;
      previewExpanded = !previewExpanded;
      renderCurrentOverlay();
      return;
    }

    // Legacy fallback alias
    if (eventType === 'toggle') {
      if (phase === 'idle' && isMainWindowFocused()) return;
      await toggleDictation();
    }
  };

  const handleForegroundKeyInput = (
    input: PcAppBeforeInputEventInput,
    options?: MatchPcAppMenuShortcutOptions,
  ): boolean => {
    if (!isHotkeyCaptureActive()) return false;
    if (options?.altGraphActive) return false;
    if (input.type !== 'keyDown') return false;
    if (input.isComposing || input.key === 'Process' || input.key === 'AltGraph') return false;
    if (input.control || input.meta || input.alt || input.shift) return false;
    let isRepeat = Boolean(input.isAutoRepeat);
    if (Array.isArray(input.modifiers)) {
      for (const mod of input.modifiers) {
        if (typeof mod !== 'string') continue;
        const norm = mod.trim().toLowerCase();
        if (DISALLOWED_FOREGROUND_VOICE_MODIFIERS.has(norm)) return false;
        if (norm === 'isautorepeat') isRepeat = true;
      }
    }

    const key = typeof input.key === 'string' ? input.key : '';
    const code = typeof input.code === 'string' ? input.code : '';
    let hotkeyEvent: 'tab_press' | 'confirm_space' | 'cancel_esc' | null = null;
    if (key === 'Tab' || code === 'Tab') {
      hotkeyEvent = 'tab_press';
    } else if (key === ' ' || key === 'Spacebar' || code === 'Space') {
      hotkeyEvent = 'confirm_space';
    } else if (key === 'Escape' || key === 'Esc' || code === 'Escape') {
      hotkeyEvent = 'cancel_esc';
    }
    if (!hotkeyEvent) return false;

    if (!isRepeat) {
      void handleHotkeyEvent(hotkeyEvent);
    }
    return true;
  };

  const processHotkeyStdoutText = (text: string): void => {
    if (!text) return;
    hotkeyStdoutBuffer += text;
    let idx = hotkeyStdoutBuffer.indexOf('\n');
    while (idx !== -1) {
      const line = hotkeyStdoutBuffer.slice(0, idx).trim();
      hotkeyStdoutBuffer = hotkeyStdoutBuffer.slice(idx + 1);
      idx = hotkeyStdoutBuffer.indexOf('\n');
      if (!line) continue;
      try {
        const parsed = JSON.parse(line) as { type?: string };
        if (
          parsed?.type === 'double_tap'
          || parsed?.type === 'single_tap'
          || parsed?.type === 'confirm_space'
          || parsed?.type === 'tab_press'
          || parsed?.type === 'cancel_esc'
          || parsed?.type === 'toggle'
        ) {
          void handleHotkeyEvent(parsed.type);
        }
      } catch {
        // Ignore malformed stdout line.
      }
    }
  };

  const spawnHotkeyMonitor = (): void => {
    if (disposed || !enabled || !started || !isSupportedPlatform) return;
    if (hotkeyProc) return;
    const bin = deps.getSpeechHelperPath();
    if (!bin) return;

    clearHotkeyRestartTimer();
    try {
      const proc = spawnHelper(bin, ['hotkey']);
      const procEpoch = ++hotkeyProcEpoch;
      hotkeyProc = proc;
      hotkeyStdoutBuffer = '';
      hotkeyStdoutDecoder = new StringDecoder('utf8');
      lastSyncedDictationActive = null;
      syncHotkeyDictationState(true);

      proc.stdout?.on('data', (chunk: Buffer | string) => {
        if (procEpoch !== hotkeyProcEpoch || disposed || !enabled) return;
        const text = typeof chunk === 'string' ? chunk : hotkeyStdoutDecoder.write(chunk);
        processHotkeyStdoutText(text);
      });

      proc.stdout?.once('end', () => {
        if (procEpoch !== hotkeyProcEpoch || disposed || !enabled) return;
        const tail = hotkeyStdoutDecoder.end();
        processHotkeyStdoutText(tail ? `${tail}\n` : '\n');
      });

      const scheduleRestart = () => {
        if (hotkeyProc === proc) {
          hotkeyProc = null;
        }
        if (disposed || !enabled || !started) return;
        if (hotkeyRestartTimer !== null) return;
        hotkeyRestartTimer = setTimeout(() => {
          hotkeyRestartTimer = null;
          spawnHotkeyMonitor();
        }, 1_500);
        if (typeof hotkeyRestartTimer.unref === 'function') {
          hotkeyRestartTimer.unref();
        }
      };

      proc.once('exit', (code, signal) => {
        if (procEpoch === hotkeyProcEpoch && !disposed && enabled && started && ((code !== null && code !== 0) || signal !== null)) {
          helperErrorLogger.logExit('hotkey helper', code, signal);
        }
        scheduleRestart();
      });
      proc.once('error', (err) => {
        if (procEpoch === hotkeyProcEpoch && !disposed && enabled && started) {
          helperErrorLogger.logInvocationError('hotkey helper', err);
        }
        scheduleRestart();
      });
    } catch (err) {
      helperErrorLogger.logInvocationError('hotkey helper', err);
      hotkeyProc = null;
    }
  };

  const stopHelpers = async (abortActiveDictation: boolean): Promise<void> => {
    clearHotkeyRestartTimer();
    const shouldAbort = abortActiveDictation && (phase === 'starting' || phase === 'listening' || phase === 'draining');
    const backendToAbort = activeBackend;
    const remoteSessionIdToAbort = activeRemoteSessionId;
    activeSessionId += 1;
    cancelRequestedDuringStart = true;
    pendingStartCompletion = null;
    hideOverlay();
    resetActiveDictationState();

    const hk = hotkeyProc;
    hotkeyProcEpoch += 1;
    hotkeyProc = null;
    terminateChild(hk);

    const ov = overlayProc;
    overlayProc = null;
    terminateChild(ov);
    destroyWinOverlayWindow();

    if (shouldAbort) {
      try {
        await stopBackend(backendToAbort, remoteSessionIdToAbort, { abort: true });
      } catch {
        // Ignore stop errors during teardown.
      }
    }
  };

  const start = (): void => {
    if (disposed || !isSupportedPlatform) return;
    started = true;
    if (enabled) {
      spawnHotkeyMonitor();
    }
  };

  const setEnabled = async (nextEnabled: boolean): Promise<boolean> => {
    if (disposed) return enabled;
    if (!isSupportedPlatform) {
      enabled = false;
      return false;
    }
    const normalized = Boolean(nextEnabled);
    enabled = normalized;
    store.save(normalized);
    if (normalized) {
      if (started) {
        spawnHotkeyMonitor();
      }
    } else {
      await stopHelpers(true);
    }
    deps.onStateChanged?.(enabled);
    return enabled;
  };

  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
    started = false;
    await stopHelpers(true);
  };

  const setActiveTarget = (nextTarget: GlobalVoiceActiveTarget | null): void => {
    activeTarget = normalizeGlobalVoiceActiveTarget(nextTarget);
    if (phase === 'starting' || phase === 'listening' || phase === 'draining') {
      renderCurrentOverlay();
    }
  };

  return {
    isEnabled: () => enabled,
    isActive: () => phase !== 'idle',
    start,
    setEnabled,
    setActiveTarget,
    getActiveTarget: () => activeTarget,
    handleForegroundKeyInput,
    toggleDictation,
    dispose,
  };
}
