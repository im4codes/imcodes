import { execFile, spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, constants as fsConstants, lstatSync, mkdtempSync, realpathSync } from 'node:fs';
import { access, chmod, chown, lstat, mkdtemp, open, readdir, readFile, readlink, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, win32 as pathWin32 } from 'node:path';
import { inflateSync } from 'node:zlib';
import WebSocket from 'ws';
import { attachPipeStdinErrorHandler } from '../util/child-stdin.js';
import {
  chunkUtf16UnitsForMacos,
  COMPUTER_USE_BROWSER_SNAPSHOT_DEFAULT_MAX_NODES,
  COMPUTER_USE_DRAG_DURATION_MAX_MS,
  COMPUTER_USE_DRAG_DURATION_MIN_MS,
  COMPUTER_USE_BROWSER_WAIT_DEFAULT_MS,
  COMPUTER_USE_BROWSER_WAIT_MAX_MS,
  COMPUTER_USE_BROWSER_WAIT_MIN_MS,
  COMPUTER_USE_IMAGE_MAX_WIDTH_MAX,
  COMPUTER_USE_IMAGE_MAX_WIDTH_MIN,
  COMPUTER_USE_IMAGE_QUALITY_MAX,
  COMPUTER_USE_IMAGE_QUALITY_MIN,
  COMPUTER_USE_MAX_ERROR_BYTES,
  COMPUTER_USE_MAX_TEXT_BYTES,
  COMPUTER_USE_MAX_IMAGE_BASE64_BYTES,
  COMPUTER_USE_MAX_ARGUMENT_BYTES,
  COMPUTER_USE_MIN_TIMEOUT_MS,
  COMPUTER_USE_ACCESSIBILITY_TREE_TOOL,
  COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL,
  COMPUTER_USE_WAIT_SCREEN_CHANNEL_DELTA_THRESHOLD,
  COMPUTER_USE_WAIT_SCREEN_MAX_GRID_SAMPLES,
  COMPUTER_USE_WAIT_SCREEN_POLL_DEFAULT_MS,
  COMPUTER_USE_WAIT_SCREEN_THRESHOLD_DEFAULT,
  COMPUTER_USE_WAIT_SCREEN_TIMEOUT_DEFAULT_MS,
  COMPUTER_USE_STATE_DEFAULT_MAX_NODES,
  COMPUTER_USE_STATE_MAX_DEPTH,
  COMPUTER_USE_STATE_MAX_NODES,
  COMPUTER_USE_UNLOCK_SCREEN_TOOL,
  DEFAULT_UI_TREE_BLOCKLIST_APPS,
  DIRECT_INPUT_PARTIAL_DELIVERY_ERROR,
  computerUseBatchMinRetryStepMarginMs,
  computerUseDefaultTimeoutMs,
  computerUseMaxTimeoutMs,
  extractLeadingBatchErrorCode,
  formatUiTreeAppBlockedError,
  formatUiTreeAppBlockedMessage,
  hasNonAsciiChars,
  isCdpTimeoutBatchError,
  isUiTreeBatchPreflightCandidate,
  matchBlockedUiTreeApp,
  normalizeUiTreeBlocklistApps,
  parseComputerUseScreenRegion,
  MACOS_CGEVENT_MAX_UNICODE_UNITS,
  parseFastCoordinateClickArgs,
  resolveComputerUseBatchExplicitRetries,
  resolveComputerUseBatchRetryDelayRange,
  resolveComputerUseBatchStepDelayRange,
  resolveComputerUseBatchStepMaxRetries,
  sampleComputerUseStepDelayMs,
  tokenizeKeyboardTextSegments,
  validateComputerUseArguments,
  type ComputerUseContentItem,
  type ComputerUseRequest,
  type ComputerUseResult,
  type ComputerUseScreenRegion,
  type ComputerUseToolName,
  type CoordinateClickButton,
  type CoordinateClickParams,
  type KeyboardTextSegment,
} from '../../shared/computer-use.js';
import {
  WINDOWS_COMPILED_RELEASE_SIGNER_SHA256,
  verifyWindowsAuthenticodeSigners,
} from './windows-artifact-trust.js';
import { TIMELINE_HISTORY_ERROR_REASONS } from '../../shared/timeline-history-errors.js';
import {
  MACOS_AIDESK_APP_NAME,
  MACOS_COMPUTER_USE_APP_NAME,
  MACOS_COMPUTER_USE_RUNTIME_ROOT,
  verifyMacosComputerUseExecutable,
} from './macos-computer-use.js';
import {
  buildBrowserUserAgentMetadata,
  findTrustedMacosBrowserSpec,
} from '../../shared/browser-cdp-config.js';
import {
  CONTROLLED_NODE_MACOS_APP_EXECUTABLE_PATH,
} from '../../shared/controlled-node-macos-app.js';
import { appleDesignatedRequirement } from '../../shared/macos-code-requirement.js';
import {
  MACOS_LAUNCHCTL_PATH,
  macosUserSessionLaunchctlArgs,
  resolveMacosConsoleUser,
  resolveMacosUserSession,
  type MacosUserSession,
} from './user-session-launcher.js';
import {
  allowLinuxComputerUseHelperFiles,
  resolveActiveLinuxDesktopUser,
  resolveLinuxDesktopSessionEnv,
} from './linux-desktop-session.js';
import {
  registerBrowserProcessResource,
  registerMcpProcessResource,
  releaseSessionResource,
  sessionResourceOwnerFromEnv,
  startSessionResourceExpirySweep,
  touchSessionResource,
} from '../daemon/session-resource-service.js';
import type { SessionResourceOwner } from '../daemon/session-resource-registry.js';

export const WINDOWS_DEFAULT_OCU_DIR = 'C:\\ProgramData\\imcodes-node\\computer-use-helper';
const WINDOWS_DEFAULT_OCU_EXE = `${WINDOWS_DEFAULT_OCU_DIR}\\open-computer-use.exe`;
const SHELL_SESSION1_OUTPUT_MAX_BYTES = 96 * 1024;
const OPEN_COMPUTER_USE_STDOUT_MAX_BYTES = 24 * 1024 * 1024;
const COMPUTER_USE_STATE_DEFAULT_MAX_DEPTH = 64;
const COMPUTER_USE_STATE_MAX_TEXT_BYTES = 48 * 1024;
const OPEN_COMPUTER_USE_BINARY = process.platform === 'win32' ? 'open-computer-use.exe' : 'open-computer-use';
const MACOS_OPEN_COMPUTER_USE_APP_EXECUTABLE = join(
  MACOS_COMPUTER_USE_APP_NAME,
  'Contents',
  'MacOS',
  'OpenComputerUse',
);
const MACOS_AIDESK_APP_EXECUTABLE = join(
  MACOS_AIDESK_APP_NAME,
  'Contents',
  'MacOS',
  'aidesk-agent',
);

function platformArchKey(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  return `${platform}-${arch === 'arm64' ? 'arm64' : 'x64'}`;
}

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function truncateUtf8(value: string, maxBytes: number): { value: string; truncated: boolean } {
  if (utf8Bytes(value) <= maxBytes) return { value, truncated: false };
  let low = 0;
  let high = value.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (utf8Bytes(value.slice(0, mid)) <= maxBytes) low = mid;
    else high = mid - 1;
  }
  return { value: value.slice(0, low), truncated: true };
}

async function fileExists(path: string): Promise<boolean> {
  try { await access(path); return true; } catch { return false; }
}

export function openComputerUseCandidateBinariesForTest(
  moduleFilePath?: string,
  entryFilePath?: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string[] {
  return openComputerUseCandidateBinaries({ moduleFilePath, entryFilePath, platform, arch });
}

function pushPackagedHelperCandidates(
  candidates: Array<string | undefined>,
  baseDir: string,
  key: string,
  platform: NodeJS.Platform,
  binary: string,
): void {
  const helperRoots = [
    resolve(baseDir, '..', 'computer-use-helper', key),
    resolve(baseDir, '..', '..', 'computer-use-helper', key),
    resolve(baseDir, '..', '..', 'dist', 'computer-use-helper', key),
  ];
  if (platform === 'darwin') {
    candidates.push(...helperRoots.map((root) => join(root, MACOS_OPEN_COMPUTER_USE_APP_EXECUTABLE)));
  }
  candidates.push(
    // npm package layout: dist/src/index.js -> dist/computer-use-helper/<platform-arch>/...
    join(helperRoots[0]!, binary),
    // module layout: dist/src/node/computer-use-runner.js -> dist/computer-use-helper/<platform-arch>/...
    join(helperRoots[1]!, binary),
    // source/dev checkout layout: src/... -> dist/computer-use-helper/<platform-arch>/...
    join(helperRoots[2]!, binary),
  );
}

interface OpenComputerUseResolutionOptions {
  moduleFilePath?: string;
  entryFilePath?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

function openComputerUseCandidateBinaries(options: OpenComputerUseResolutionOptions = {}): string[] {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const key = platformArchKey(platform, arch);
  const binary = platform === 'win32' ? 'open-computer-use.exe' : 'open-computer-use';
  const helperDir = env.IMCODES_COMPUTER_USE_HELPER_DIR?.trim();
  const candidates: Array<string | undefined> = [
    env.IMCODES_COMPUTER_USE_EXE?.trim(),
    platform === 'darwin' && helperDir ? join(helperDir, MACOS_AIDESK_APP_EXECUTABLE) : undefined,
    platform === 'darwin' && helperDir ? join(helperDir, MACOS_OPEN_COMPUTER_USE_APP_EXECUTABLE) : undefined,
    helperDir ? join(helperDir, binary) : undefined,
  ];

  if (options.moduleFilePath) {
    let realModule = options.moduleFilePath;
    try { realModule = realpathSync(options.moduleFilePath); } catch { /* best effort */ }
    pushPackagedHelperCandidates(candidates, dirname(resolve(realModule)), key, platform, binary);
    if (realModule !== options.moduleFilePath) {
      pushPackagedHelperCandidates(candidates, dirname(resolve(options.moduleFilePath)), key, platform, binary);
    }
  }
  const entryFilePath = options.entryFilePath === undefined ? process.argv[1] : options.entryFilePath;
  if (entryFilePath) {
    let realEntry = entryFilePath;
    try { realEntry = realpathSync(entryFilePath); } catch { /* best effort */ }
    pushPackagedHelperCandidates(candidates, dirname(resolve(realEntry)), key, platform, binary);
    if (realEntry !== entryFilePath) {
      pushPackagedHelperCandidates(candidates, dirname(resolve(entryFilePath)), key, platform, binary);
    }
  }
  candidates.push(
    ...(platform === 'darwin' ? [
      join(MACOS_COMPUTER_USE_RUNTIME_ROOT, MACOS_AIDESK_APP_EXECUTABLE),
      join(MACOS_COMPUTER_USE_RUNTIME_ROOT, MACOS_OPEN_COMPUTER_USE_APP_EXECUTABLE),
    ] : []),
    // Build-tree fallback for local development and tests.
    resolve(cwd, 'dist', 'computer-use-helper', key, binary),
    resolve(cwd, 'computer-use-helper', key, binary),
    // controlled-node / manually-installed sidecar next to the running executable.
    join(dirname(process.execPath), 'computer-use-helper', binary),
    join(dirname(process.execPath), 'computer-use-helper', key, binary),
    ...(platform === 'linux' ? [
      `/opt/imcodes/computer-use-helper/${binary}`,
      `/opt/imcodes/computer-use-helper/${key}/${binary}`,
      `/usr/lib/node_modules/imcodes/dist/computer-use-helper/${key}/${binary}`,
      `/usr/local/lib/node_modules/imcodes/dist/computer-use-helper/${key}/${binary}`,
      `/var/lib/imcodes-node/computer-use-helper/${binary}`,
      `/var/lib/imcodes-node/computer-use-helper/${key}/${binary}`,
    ] : []),
    platform === 'win32' ? WINDOWS_DEFAULT_OCU_EXE : undefined,
    binary,
  );

  const unique = new Set<string>();
  return candidates.filter((value): value is string => {
    if (!value || unique.has(value)) return false;
    unique.add(value);
    return true;
  });
}

export async function resolveOpenComputerUseBinaryForTest(options: OpenComputerUseResolutionOptions & {
  fileExists: (path: string) => Promise<boolean>;
  verifyTrustedArtifact: (path: string) => Promise<boolean>;
}): Promise<string> {
  const platform = options.platform ?? process.platform;
  const candidates = openComputerUseCandidateBinaries(options);
  const signedWindowsRelease = platform === 'win32'
    && /^[a-f0-9]{64}$/.test(WINDOWS_COMPILED_RELEASE_SIGNER_SHA256);
  const requireTrustedArtifact = signedWindowsRelease || platform === 'darwin';
  return selectOpenComputerUseBinaryForTest(candidates, {
    requireReleaseSignature: requireTrustedArtifact,
    explicitOverride: options.env?.IMCODES_COMPUTER_USE_EXE?.trim(),
    fileExists: options.fileExists,
    verifySignature: options.verifyTrustedArtifact,
    unavailableError: platform === 'darwin'
      ? 'signed_macos_open_computer_use_helper_unavailable'
      : 'signed_open_computer_use_helper_unavailable',
  });
}

async function resolveOpenComputerUseBinary(): Promise<string> {
  return resolveOpenComputerUseBinaryForCurrentProcessForTest({
    platform: process.platform,
    arch: process.arch,
    env: process.env,
    cwd: process.cwd(),
    fileExists,
    verifyTrustedArtifact: async (candidate) => {
      if (process.platform === 'darwin') {
        try {
          await verifyMacosComputerUseExecutable(candidate);
          return true;
        } catch {
          return false;
        }
      }
      return verifyWindowsAuthenticodeSigners([candidate], WINDOWS_COMPILED_RELEASE_SIGNER_SHA256);
    },
  });
}

export async function resolveOpenComputerUseBinaryForCurrentProcessForTest(options: Omit<
  Parameters<typeof resolveOpenComputerUseBinaryForTest>[0],
  'moduleFilePath'
>): Promise<string> {
  // The controlled-node executable is an esbuild CJS/SEA bundle. In that
  // format `import.meta.url` is undefined. Resolve from the running entry and
  // cwd candidates instead; both ESM daemon builds and SEA executables put the
  // helper beside that entry, and neither route can throw ERR_INVALID_ARG_TYPE.
  return resolveOpenComputerUseBinaryForTest(options);
}

export async function selectOpenComputerUseBinaryForTest(
  candidates: readonly string[],
  options: {
    requireReleaseSignature: boolean;
    explicitOverride?: string;
    fileExists: (path: string) => Promise<boolean>;
    verifySignature: (path: string) => Promise<boolean>;
    unavailableError?: string;
  },
): Promise<string> {
  for (let index = 0; index < candidates.length; index++) {
    const candidate = candidates[index]!;
    if (options.requireReleaseSignature) {
      // Production Windows builds never execute a PATH-resolved or missing
      // helper. Every concrete candidate must re-establish the exact release
      // signer immediately before it can be selected.
      if (!pathWin32.isAbsolute(candidate) || !await options.fileExists(candidate)) continue;
      if (await options.verifySignature(candidate)) {
        return candidate;
      }
      continue;
    }
    // Development builds preserve explicit/PATH override behavior.
    if (index === 0 && options.explicitOverride) return candidate;
    if (candidate === OPEN_COMPUTER_USE_BINARY) return candidate;
    if (await options.fileExists(candidate)) return candidate;
  }
  if (options.requireReleaseSignature) {
    throw new Error(options.unavailableError ?? 'signed_open_computer_use_helper_unavailable');
  }
  return OPEN_COMPUTER_USE_BINARY;
}

export async function verifyOpenComputerUseBinaryForLaunchForTest(
  binary: string,
  platform: NodeJS.Platform = process.platform,
  verifyMacos: (path: string) => Promise<void> = verifyMacosComputerUseExecutable,
  verifyWindows: (paths: readonly string[], signerSha256: string) => Promise<boolean> = verifyWindowsAuthenticodeSigners,
): Promise<void> {
  if (platform === 'darwin') {
    await verifyMacos(binary);
    return;
  }
  if (platform !== 'win32' || !/^[a-f0-9]{64}$/.test(WINDOWS_COMPILED_RELEASE_SIGNER_SHA256)) return;
  if (!pathWin32.isAbsolute(binary)
    || !await verifyWindows([binary], WINDOWS_COMPILED_RELEASE_SIGNER_SHA256)) {
    throw new Error('signed_open_computer_use_helper_authenticity_failed');
  }
}

async function verifyOpenComputerUseBinaryForLaunch(binary: string): Promise<void> {
  await verifyOpenComputerUseBinaryForLaunchForTest(binary);
}

interface ComputerUseReturnOptions {
  includeImage: boolean;
  includeState: boolean;
  imageFormat: 'jpeg' | 'png' | 'webp';
  explicitImageFormat?: 'jpeg' | 'png' | 'webp';
  imageQuality: number;
  imageMaxWidth: number;
}

const COMPUTER_USE_INTERNAL_ARG_KEYS = new Set([
  'includeImage',
  'includeState',
  'returnStateAfter',
  'returnSnapshotAfter',
  'imageFormat',
  'imageQuality',
  'imageMaxWidth',
  'duration_ms',
  'smooth',
  'maxNodes',
  'maxDepth',
  'snapshotId',
]);

function stripInternalArgs(args: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!args) return null;
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (COMPUTER_USE_INTERNAL_ARG_KEYS.has(key)) {
      changed = true;
      continue;
    }
    next[key] = value;
  }
  return changed ? next : args;
}

function parseReturnOptions(tool: string, args: Record<string, unknown> | null): ComputerUseReturnOptions {
  const format = args?.imageFormat;
  const quality = args?.imageQuality;
  const maxWidth = args?.imageMaxWidth;
  const returnStateAfter = typeof args?.returnStateAfter === 'string' ? args.returnStateAfter : 'none';
  const explicitImageFormat = format === 'png' || format === 'webp' || format === 'jpeg' ? format : undefined;
  return {
    includeImage: args?.includeImage === true || returnStateAfter === 'snapshot',
    includeState: args?.includeState === true || returnStateAfter !== 'none' || !isActionTool(tool),
    imageFormat: explicitImageFormat ?? 'jpeg',
    ...(explicitImageFormat ? { explicitImageFormat } : {}),
    imageQuality: typeof quality === 'number' && Number.isFinite(quality)
      ? Math.min(Math.max(Math.round(quality), COMPUTER_USE_IMAGE_QUALITY_MIN), COMPUTER_USE_IMAGE_QUALITY_MAX)
      : 60,
    imageMaxWidth: typeof maxWidth === 'number' && Number.isFinite(maxWidth)
      ? Math.min(Math.max(Math.round(maxWidth), COMPUTER_USE_IMAGE_MAX_WIDTH_MIN), COMPUTER_USE_IMAGE_MAX_WIDTH_MAX)
      : 1280,
  };
}


function boundedInteger(value: unknown, fallback: number, maximum: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(Math.max(Math.round(value), 1), maximum)
    : fallback;
}

function forwardedComputerUseArgs(tool: string, args: Record<string, unknown> | null): Record<string, unknown> {
  const forwarded = stripInternalArgs(args) ?? {};
  if (tool !== 'get_app_state' && tool !== COMPUTER_USE_ACCESSIBILITY_TREE_TOOL) return forwarded;
  return {
    ...forwarded,
    text_limit: forwarded.text_limit ?? 1_000,
    max_tree_nodes: boundedInteger(args?.maxNodes, COMPUTER_USE_STATE_DEFAULT_MAX_NODES, COMPUTER_USE_STATE_MAX_NODES),
    max_tree_depth: boundedInteger(args?.maxDepth, COMPUTER_USE_STATE_DEFAULT_MAX_DEPTH, COMPUTER_USE_STATE_MAX_DEPTH),
  };
}

function openComputerUseMcpToolArgs(tool: string, args: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...args };
  if (tool === 'click') {
    if (next.mouse_button === undefined && typeof next.button === 'string') next.mouse_button = next.button;
    if (next.click_count === undefined && typeof next.clicks === 'number') next.click_count = next.clicks;
    delete next.button;
    delete next.clicks;
  }
  return next;
}

/** Map the public semantic observation verb to the signed helper's tree API. */
function helperToolName(tool: string): string {
  return tool === COMPUTER_USE_ACCESSIBILITY_TREE_TOOL ? 'get_app_state' : tool;
}

function isNoAppStateError(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  if (!(raw as { isError?: unknown }).isError) return false;
  const content = (raw as { content?: unknown }).content;
  if (!Array.isArray(content)) return false;
  return content.some((item) => Boolean(item
    && typeof item === 'object'
    && !Array.isArray(item)
    && (item as { type?: unknown }).type === 'text'
    && typeof (item as { text?: unknown }).text === 'string'
    && (item as { text: string }).text.includes('No app state is available')));
}

function throwIfSignalAborted(signal?: AbortSignal, message = 'aborted'): void {
  if (signal?.aborted) {
    throw new Error(message);
  }
}

const MACOS_LSAPPINFO_PATH = '/usr/bin/lsappinfo';
const MACOS_LSAPPINFO_PROBE_TIMEOUT_MS = 1_500;

function isOfficialMacosOcuHelperBinary(binary: string): boolean {
  if (!binary) return false;
  return binary.endsWith(MACOS_AIDESK_APP_EXECUTABLE) || binary.endsWith(MACOS_OPEN_COMPUTER_USE_APP_EXECUTABLE);
}

export function shouldUseMacosLsappinfoForegroundProbeForTest(opts: {
  platform: NodeJS.Platform;
  binary: string;
  env?: NodeJS.ProcessEnv;
}): boolean {
  if (opts.platform !== 'darwin') return false;
  const env = opts.env ?? {};
  if (env.IMCODES_COMPUTER_USE_EXE?.trim() || env.IMCODES_COMPUTER_USE_HELPER_DIR?.trim()) {
    return false;
  }
  return isOfficialMacosOcuHelperBinary(opts.binary);
}

function extractLsappinfoLeadingHeaderName(text: string): string | undefined {
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('"')) continue;
    const closeIdx = trimmed.indexOf('"', 1);
    if (closeIdx <= 1) continue;
    const rest = trimmed.slice(closeIdx + 1).trim();
    if (rest.startsWith('ASN:')) {
      return trimmed.slice(1, closeIdx);
    }
  }
  return undefined;
}

export function parseMacosLsappinfoForegroundForTest(text: string): ForegroundContext | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  let displayName: string | undefined;
  let plainName: string | undefined;
  let bundleName: string | undefined;
  let bundleId: string | undefined;

  const isPlaceholder = (val: string): boolean => {
    const t = val.trim();
    return !t || t === '!!none' || /^\[.*\]$/u.test(t);
  };

  const re = /(?:^|\s)"?([A-Za-z0-9_]+)"?\s*=\s*(?:"((?:\\.|[^"])*)"|(\[[^\]]*\])|([^\s"]+))/gu;
  let match: RegExpExecArray | null;
  while ((match = re.exec(trimmed)) !== null) {
    const key = match[1] ?? '';
    const rawVal = match[2] !== undefined ? match[2].replace(/\\(["\\])/gu, '$1') : (match[3] ?? match[4] ?? '');
    if (isPlaceholder(rawVal)) continue;
    const val = rawVal.trim();
    switch (key) {
      case 'LSDisplayName':
        displayName ??= val;
        break;
      case 'name':
      case 'AppName':
        plainName ??= val;
        break;
      case 'CFBundleName':
        bundleName ??= val;
        break;
      case 'bundleID':
      case 'CFBundleIdentifier':
        bundleId ??= val;
        break;
      default:
        break;
    }
  }

  const headerName = extractLsappinfoLeadingHeaderName(trimmed);
  const validHeaderName = headerName && !isPlaceholder(headerName) ? headerName.trim() : undefined;
  const app = displayName ?? plainName ?? bundleName ?? validHeaderName;
  if (!app) return null;
  return {
    app,
    ...(bundleId ? { appId: bundleId } : {}),
  };
}

export async function probeMacosLsappinfoForegroundForTest(opts: {
  deadlineMs: number;
  signal?: AbortSignal;
  isRoot?: () => boolean;
  resolveAquaUid?: () => Promise<number | null>;
  execText?: (file: string, args: string[], timeoutMs: number, signal?: AbortSignal) => Promise<ExecOutcome>;
}): Promise<ForegroundContext | null> {
  throwIfSignalAborted(opts.signal);
  const remFront = opts.deadlineMs - Date.now();
  if (remFront <= 0) throw new Error(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED);

  const execFn = opts.execText ?? ((file, args, timeoutMs, sig) => execFileBounded(file, args, timeoutMs, undefined, sig));
  const isRoot = opts.isRoot ?? (() => typeof process.getuid === 'function' && process.getuid() === 0);

  let prefixCmd = MACOS_LSAPPINFO_PATH;
  let prefixArgs: string[] = [];
  if (isRoot()) {
    const uidTimeoutMs = Math.min(MACOS_LSAPPINFO_PROBE_TIMEOUT_MS, remFront);
    const uidUsesBatchDeadline = remFront <= MACOS_LSAPPINFO_PROBE_TIMEOUT_MS;
    let uidTimer: ReturnType<typeof setTimeout> | undefined;
    let uidDeadlineReached = false;
    let uid: number | null = null;
    try {
      const resolveFn = opts.resolveAquaUid ?? (async () => (await resolveMacosConsoleUser()).uid);
      uid = await raceWithAbort(
        Promise.race([
          resolveFn(),
          new Promise<never>((_, reject) => {
            uidTimer = setTimeout(() => {
              if (uidUsesBatchDeadline) {
                uidDeadlineReached = true;
              }
              reject(new Error('lsappinfo_uid_timeout'));
            }, uidTimeoutMs);
            uidTimer.unref?.();
          }),
        ]),
        opts.signal,
      );
    } catch {
      throwIfSignalAborted(opts.signal);
      if (opts.deadlineMs - Date.now() <= 0 || uidDeadlineReached) {
        throw new Error(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED);
      }
      return null;
    } finally {
      clearTimeout(uidTimer);
    }
    throwIfSignalAborted(opts.signal);
    if (uid === null) return null;
    prefixCmd = MACOS_LAUNCHCTL_PATH;
    prefixArgs = ['asuser', String(uid), MACOS_LSAPPINFO_PATH];
  }

  const remFrontNow = opts.deadlineMs - Date.now();
  if (remFrontNow <= 0) throw new Error(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED);
  const frontUsesBatchDeadline = remFrontNow <= MACOS_LSAPPINFO_PROBE_TIMEOUT_MS;
  const frontOut = await execFn(
    prefixCmd,
    [...prefixArgs, 'front'],
    Math.min(MACOS_LSAPPINFO_PROBE_TIMEOUT_MS, remFrontNow),
    opts.signal,
  );
  throwIfSignalAborted(opts.signal);
  if (opts.deadlineMs - Date.now() <= 0 || (frontOut.timedOut && frontUsesBatchDeadline)) {
    throw new Error(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED);
  }
  if (frontOut.error) return null;
  const asn = frontOut.stdout.trim();
  if (!asn || /[\s\0]/u.test(asn) || !asn.startsWith('ASN:')) {
    return null;
  }

  const remInfo = opts.deadlineMs - Date.now();
  if (remInfo <= 0) throw new Error(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED);
  const infoUsesBatchDeadline = remInfo <= MACOS_LSAPPINFO_PROBE_TIMEOUT_MS;
  const infoOut = await execFn(
    prefixCmd,
    [...prefixArgs, 'info', '-only', 'name', '-only', 'bundleID', asn],
    Math.min(MACOS_LSAPPINFO_PROBE_TIMEOUT_MS, remInfo),
    opts.signal,
  );
  throwIfSignalAborted(opts.signal);
  if (opts.deadlineMs - Date.now() <= 0 || (infoOut.timedOut && infoUsesBatchDeadline)) {
    throw new Error(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED);
  }
  if (infoOut.error) return null;
  return parseMacosLsappinfoForegroundForTest(infoOut.stdout);
}

async function waitBatchStepDelay(
  delayMs: number,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<'ok' | 'aborted' | 'deadline'> {
  if (signal?.aborted) return 'aborted';
  if (delayMs <= 0) return 'ok';
  const remMs = deadlineMs - Date.now();
  if (remMs <= 0) return 'deadline';
  try {
    await sleepCancellable(Math.min(delayMs, remMs), signal);
  } catch {
    return 'aborted';
  }
  if (remMs < delayMs || deadlineMs - Date.now() <= 0) return 'deadline';
  return 'ok';
}

function sleepCancellable(ms: number, signal?: AbortSignal, abortMessage = 'aborted'): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error(abortMessage));
  }
  const waitMs = Math.max(0, ms);
  if (waitMs === 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error(abortMessage));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, waitMs);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  onAbortCleanup?: () => void,
  abortMessage = 'aborted',
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    onAbortCleanup?.();
    return Promise.reject(new Error(abortMessage));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      onAbortCleanup?.();
      reject(new Error(abortMessage));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function combinedFetchSignal(timeoutMs: number, signal?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), Math.max(1, timeoutMs));
  timer.unref?.();
  const onAbort = () => controller.abort(signal?.reason ?? new Error('aborted'));
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      controller.abort(signal.reason ?? new Error('aborted'));
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    },
  };
}

interface JsonRpcResponse { id?: unknown; result?: unknown; error?: { message?: unknown } | unknown }

type PendingMcp = {
  resolve: (value: JsonRpcResponse) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
};

class OpenComputerUseMcpClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = '';
  private nextId = 1;
  private pending = new Map<number, PendingMcp>();
  private starting: Promise<void> | null = null;
  private resourceId: string | null = null;

  constructor(
    private readonly binary: string,
    private readonly resourceOwner: SessionResourceOwner | null,
  ) {}

  async callTool(
    tool: string,
    args: Record<string, unknown>,
    deadlineMsOrTimeout: number,
    isAbsoluteDeadline = false,
    signal?: AbortSignal,
  ): Promise<unknown> {
    throwIfSignalAborted(signal);
    const deadlineMs = isAbsoluteDeadline ? deadlineMsOrTimeout : (Date.now() + deadlineMsOrTimeout);
    remainingMsOrThrow(deadlineMs, 'open_computer_use_mcp_timeout:tools/call');
    await this.ensureStarted(deadlineMs, signal);
    throwIfSignalAborted(signal);
    const rem = remainingMsOrThrow(deadlineMs, 'open_computer_use_mcp_timeout:tools/call');
    const helperTool = helperToolName(tool);
    return await this.request('tools/call', {
      name: helperTool,
      arguments: openComputerUseMcpToolArgs(helperTool, args),
    }, rem, signal);
  }

  async close(): Promise<void> {
    this.rejectAll(new Error('open_computer_use_mcp_closed'));
    const child = this.child;
    await this.releaseResource();
    child?.kill();
    this.child = null;
    this.starting = null;
    this.buffer = '';
  }

  private async ensureStarted(deadlineMs: number, signal?: AbortSignal): Promise<void> {
    throwIfSignalAborted(signal);
    if (this.child && !this.child.killed && this.child.exitCode === null) return;
    if (!this.starting) {
      this.starting = this.start(deadlineMs).finally(() => {
        this.starting = null;
      });
    }
    const rem = remainingMsOrThrow(deadlineMs, 'open_computer_use_mcp_timeout:initialize');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await raceWithAbort(
        Promise.race([
          this.starting,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('open_computer_use_mcp_timeout:initialize')), rem);
            timer.unref?.();
          }),
        ]),
        signal,
        () => {
          void this.close().catch(() => {});
        },
      );
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async start(deadlineMs: number): Promise<void> {
    await this.close();
    await verifyOpenComputerUseBinaryForLaunch(this.binary);
    remainingMsOrThrow(deadlineMs, 'open_computer_use_mcp_timeout:initialize');
    let env: NodeJS.ProcessEnv = process.env;
    let spawnUid: number | undefined;
    let spawnGid: number | undefined;
    let spawnCwd: string | undefined;

    if (process.platform === 'win32') {
      env = { ...process.env, OPEN_COMPUTER_USE_WINDOWS_ALLOW_UIA_TEXT_FALLBACK: '1' };
    } else if (process.platform === 'linux') {
      env = resolveLinuxDesktopSessionEnv(process.env);
      if (typeof process.getuid === 'function' && process.getuid() === 0) {
        const guiUser = resolveActiveLinuxDesktopUser();
        if (guiUser) {
          spawnUid = guiUser.uid;
          spawnGid = guiUser.gid;
          spawnCwd = guiUser.home;
          await allowLinuxComputerUseHelperFiles();
        }
      }
    }

    remainingMsOrThrow(deadlineMs, 'open_computer_use_mcp_timeout:initialize');
    const child = spawn(this.binary, ['mcp'], {
      windowsHide: true,
      env,
      detached: process.platform !== 'win32',
      ...(spawnUid !== undefined ? { uid: spawnUid } : {}),
      ...(spawnGid !== undefined ? { gid: spawnGid } : {}),
      ...(spawnCwd ? { cwd: spawnCwd } : {}),
    });
    this.child = child;
    try {
      if (this.resourceOwner && child.pid) {
        this.resourceId = await registerMcpProcessResource(this.resourceOwner, child.pid, true, 'computer-use-mcp');
      }
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      attachPipeStdinErrorHandler(child.stdin, (error) => {
        if (this.child === child) this.child = null;
        void this.releaseResource();
        this.rejectAll(error);
      });
      child.stdout.on('data', (chunk) => this.onStdout(String(chunk)));
      child.stderr.on('data', () => {});
      child.on('error', (error) => {
        if (this.child === child) this.child = null;
        void this.releaseResource();
        this.rejectAll(error instanceof Error ? error : new Error(String(error)));
      });
      child.on('exit', (code, signal) => {
        if (this.child === child) this.child = null;
        void this.releaseResource();
        this.rejectAll(new Error(`open_computer_use_mcp_exited:${code ?? signal ?? 'unknown'}`));
      });
      const initTimeout = Math.min(10_000, remainingMsOrThrow(deadlineMs, 'open_computer_use_mcp_timeout:initialize'));
      await this.request('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'imcodes-controlled-node', version: '0.1.0' },
      }, initTimeout);
      this.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    } catch (error) {
      await this.close().catch(() => {});
      throw error;
    }
  }

  private request(method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) return Promise.reject(new Error('aborted'));
    if (timeoutMs <= 0) return Promise.reject(new Error(`open_computer_use_mcp_timeout:${method}`));
    const child = this.child;
    if (!child || child.killed || child.exitCode !== null) return Promise.reject(new Error('open_computer_use_mcp_not_running'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const pending = this.pending.get(id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(id);
        reject(new Error('aborted'));
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        this.pending.delete(id);
        reject(new Error(`open_computer_use_mcp_timeout:${method}`));
      }, timeoutMs);
      timer.unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        resolve: (message) => {
          signal?.removeEventListener('abort', onAbort);
          if (message.error) {
            const err = message.error;
            const text = err && typeof err === 'object' && !Array.isArray(err) && typeof (err as { message?: unknown }).message === 'string'
              ? (err as { message: string }).message
              : JSON.stringify(err);
            reject(new Error(text || `open_computer_use_mcp_error:${method}`));
            return;
          }
          resolve(message.result);
        },
        reject: (err) => {
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
        timer,
        cleanupAbort: () => {
          signal?.removeEventListener('abort', onAbort);
        },
      });
      try { this.send({ jsonrpc: '2.0', id, method, params }); }
      catch (error) {
        signal?.removeEventListener('abort', onAbort);
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private send(message: unknown): void {
    const child = this.child;
    if (!child || child.killed || child.exitCode !== null) throw new Error('open_computer_use_mcp_not_running');
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf('\n');
      if (newline < 0) return;
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      let parsed: JsonRpcResponse;
      try { parsed = JSON.parse(line) as JsonRpcResponse; } catch { continue; }
      if (typeof parsed.id !== 'number') continue;
      const pending = this.pending.get(parsed.id);
      if (!pending) continue;
      clearTimeout(pending.timer);
      pending.cleanupAbort?.();
      this.pending.delete(parsed.id);
      pending.resolve(parsed);
    }
  }

  private rejectAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.cleanupAbort?.();
      pending.reject(error);
      this.pending.delete(id);
    }
  }

  private async releaseResource(): Promise<void> {
    const resourceId = this.resourceId;
    this.resourceId = null;
    if (resourceId && this.resourceOwner) {
      await releaseSessionResource(resourceId, this.resourceOwner).catch(() => {});
    }
  }
}

let mcpClient: OpenComputerUseMcpClient | null = null;
let mcpClientBinary = '';
let mcpClientBinaryIdentity = '';
let mcpClientOwnerKey = '';
let stopComputerUseExpirySweep: (() => void) | null = null;

function computerUseOwnerKey(owner: SessionResourceOwner | null | undefined): string {
  return owner ? JSON.stringify([owner.sessionName, owner.sessionInstanceId, owner.runtimeEpoch]) : 'unowned';
}

function ensureComputerUseExpirySweep(): void {
  stopComputerUseExpirySweep ??= startSessionResourceExpirySweep();
}

export function openComputerUseBinaryIdentityForTest(
  binary: string,
  metadata: { size: number; mtimeMs: number; ino: number } | null,
): string {
  return metadata
    ? JSON.stringify([binary, metadata.size, metadata.mtimeMs, metadata.ino])
    : binary;
}

async function openComputerUseBinaryIdentity(binary: string): Promise<string> {
  const metadata = await stat(binary).catch(() => null);
  return openComputerUseBinaryIdentityForTest(binary, metadata);
}

async function openComputerUseMcpClient(owner: SessionResourceOwner | null): Promise<OpenComputerUseMcpClient> {
  const bin = await resolveOpenComputerUseBinary();
  const binaryIdentity = await openComputerUseBinaryIdentity(bin);
  const ownerKey = computerUseOwnerKey(owner);
  if (!mcpClient
    || mcpClientBinary !== bin
    || mcpClientBinaryIdentity !== binaryIdentity
    || mcpClientOwnerKey !== ownerKey) {
    await mcpClient?.close();
    mcpClient = new OpenComputerUseMcpClient(bin, owner);
    mcpClientBinary = bin;
    mcpClientBinaryIdentity = binaryIdentity;
    mcpClientOwnerKey = ownerKey;
  }
  return mcpClient;
}

let ocuMcpCallHookForTest: ((tool: string, args: Record<string, unknown>) => Promise<unknown> | unknown) | null = null;
let ocuMcpClientCallHookForTest: ((tool: string, args: Record<string, unknown>) => Promise<unknown> | unknown) | null = null;
let foregroundAppProbeHookForTest: ((deadlineMs: number, signal?: AbortSignal) => Promise<string[]> | string[]) | null = null;

export function setOcuMcpCallHookForTest(
  fn: ((tool: string, args: Record<string, unknown>) => Promise<unknown> | unknown) | null,
): void {
  if (!process.env.VITEST) throw new Error('test_only_hook');
  ocuMcpCallHookForTest = fn;
}

export function setOcuMcpClientCallHookForTest(
  fn: ((tool: string, args: Record<string, unknown>) => Promise<unknown> | unknown) | null,
): void {
  if (!process.env.VITEST) throw new Error('test_only_hook');
  ocuMcpClientCallHookForTest = fn;
}

export function setForegroundAppProbeForTest(
  fn: ((deadlineMs: number, signal?: AbortSignal) => Promise<string[]> | string[]) | null,
): void {
  if (!process.env.VITEST) throw new Error('test_only_hook');
  foregroundAppProbeHookForTest = fn;
}

export function buildWindowsForegroundProbeScriptForTest(): string {
  return [
    "$sig = '[DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow(); [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);'",
    'Add-Type -MemberDefinition $sig -Name FG -Namespace IMCodes -PassThru | Out-Null',
    '$h = [IMCodes.FG]::GetForegroundWindow()',
    'if ($h -eq [IntPtr]::Zero) { exit 0 }',
    '$p = [uint32]0',
    '[void][IMCodes.FG]::GetWindowThreadProcessId($h, [ref]$p)',
    'if ($p -gt 0) { (Get-Process -Id $p -ErrorAction SilentlyContinue).ProcessName }',
  ].join('; ');
}

async function probeForegroundAppForBlocklist(
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<string[]> {
  if (foregroundAppProbeHookForTest) {
    throwIfSignalAborted(signal);
    return await foregroundAppProbeHookForTest(deadlineMs, signal);
  }
  const rem = deadlineMs - Date.now();
  if (rem <= 50 || signal?.aborted) return [];
  const timeoutMs = Math.min(2_000, rem);
  try {
    if (process.platform === 'darwin') {
      const ctx = await probeMacosLsappinfoForegroundForTest({
        deadlineMs: Date.now() + timeoutMs,
        signal,
      });
      return [ctx?.app, ctx?.appId].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
    }
    if (process.platform === 'win32') {
      if (!process.env.IMCODES_COMPUTER_USE_EXE?.trim()
        && !process.env.IMCODES_COMPUTER_USE_HELPER_DIR?.trim()) {
        try {
          fastPointerClient ??= new FastWindowsPointerClient();
          const ctx = await fastPointerClient.queryForeground(Date.now() + timeoutMs, signal);
          const fastCandidates = [ctx?.app, ctx?.appId].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
          if (fastCandidates.length > 0) return fastCandidates;
        } catch {
          throwIfSignalAborted(signal);
        }
      }
      const remPs = deadlineMs - Date.now();
      if (remPs <= 50 || signal?.aborted) return [];
      const psScript = buildWindowsForegroundProbeScriptForTest();
      const out = await execFileBounded(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        Math.min(2_000, remPs),
        undefined,
        signal,
      );
      if (out.error || out.timedOut) return [];
      const name = out.stdout.trim();
      return name ? [name] : [];
    }
    if (process.platform === 'linux') {
      const execFn = linuxExecRunnerOverrideForTest ?? execFileBounded;
      const env = resolveLinuxDesktopSessionEnv(process.env);
      const winOut = await execFn('xprop', ['-root', '_NET_ACTIVE_WINDOW'], timeoutMs, env, signal);
      if (winOut.error || winOut.timedOut) return [];
      const widMatch = /0x[0-9a-f]+/iu.exec(winOut.stdout);
      if (!widMatch || widMatch[0] === '0x0') return [];
      const remPid = deadlineMs - Date.now();
      if (remPid <= 50 || signal?.aborted) return [];
      const propOut = await execFn('xprop', ['-id', widMatch[0], '_NET_WM_PID', 'WM_CLASS'], Math.min(1_500, remPid), env, signal);
      if (propOut.error || propOut.timedOut) return [];
      const candidates: string[] = [];
      const pidMatch = /_NET_WM_PID\(\w+\)\s*=\s*(\d+)/u.exec(propOut.stdout);
      if (pidMatch?.[1]) {
        const comm = await readFile(`/proc/${pidMatch[1]}/comm`, 'utf8').catch(() => '');
        if (comm.trim()) candidates.push(comm.trim());
      }
      const classLine = /WM_CLASS\([^)]+\)\s*=\s*(.+)/u.exec(propOut.stdout)?.[1];
      if (classLine) {
        for (const m of classLine.matchAll(/"([^"]+)"/gu)) {
          if (m[1]?.trim()) candidates.push(m[1].trim());
        }
      }
      return candidates;
    }
  } catch {
    throwIfSignalAborted(signal);
  }
  return [];
}

function resolveEffectiveUiTreeBlocklist(request: ComputerUseRequest): string[] {
  return request.uiTreeBlocklist !== undefined
    ? normalizeUiTreeBlocklistApps(request.uiTreeBlocklist)
    : [...DEFAULT_UI_TREE_BLOCKLIST_APPS];
}

async function resolveUiTreeScanTarget(
  explicitApps: readonly (string | null | undefined)[],
  blocklist: readonly string[],
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<{ blocked: string | null; resolvedApp?: string }> {
  const nonEmptyExplicit = explicitApps.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
  if (nonEmptyExplicit.length > 0) {
    return {
      blocked: blocklist.length > 0 ? matchBlockedUiTreeApp(nonEmptyExplicit, blocklist) : null,
      resolvedApp: nonEmptyExplicit[0]!.trim(),
    };
  }
  if (blocklist.length === 0) return { blocked: null };
  const probed = await probeForegroundAppForBlocklist(deadlineMs, signal);
  return {
    blocked: matchBlockedUiTreeApp(probed, blocklist),
    ...(probed[0] ? { resolvedApp: probed[0] } : {}),
  };
}

async function checkUiTreeScanBlocked(
  explicitApps: readonly (string | null | undefined)[],
  blocklist: readonly string[],
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<string | null> {
  return (await resolveUiTreeScanTarget(explicitApps, blocklist, deadlineMs, signal)).blocked;
}

function uiTreeBlockedResult(
  request: ComputerUseRequest,
  started: number,
  blockedApp: string,
): ComputerUseResult {
  return {
    correlationId: request.correlationId,
    ok: false,
    tool: request.tool,
    content: [{ type: 'text', text: formatUiTreeAppBlockedMessage(blockedApp) }],
    durationMs: Date.now() - started,
    error: formatUiTreeAppBlockedError(blockedApp),
  };
}

async function callOpenComputerUseMcpTool(
  tool: string,
  args: Record<string, unknown>,
  timeoutMs: number,
  owner: SessionResourceOwner | null,
  options?: {
    deadlineMs?: number;
    skipNoAppStateRetry?: boolean;
    signal?: AbortSignal;
    uiTreeBlocklist?: readonly string[];
  },
): Promise<unknown> {
  if (ocuMcpCallHookForTest) {
    throwIfSignalAborted(options?.signal);
    return await ocuMcpCallHookForTest(tool, args);
  }
  const deadlineMs = options?.deadlineMs ?? (Date.now() + timeoutMs);
  const callClientTool = async (callTool: string, callArgs: Record<string, unknown>): Promise<unknown> => {
    if (ocuMcpClientCallHookForTest) {
      throwIfSignalAborted(options?.signal);
      return await ocuMcpClientCallHookForTest(callTool, callArgs);
    }
    if (owner) ensureComputerUseExpirySweep();
    throwIfSignalAborted(options?.signal);
    remainingMsOrThrow(deadlineMs, 'open_computer_use_mcp_timeout');
    const client = await raceWithAbort(openComputerUseMcpClient(owner), options?.signal);
    throwIfSignalAborted(options?.signal);
    remainingMsOrThrow(deadlineMs, 'open_computer_use_mcp_timeout');
    return await client.callTool(callTool, callArgs, deadlineMs, true, options?.signal);
  };
  const result = await callClientTool(tool, args);
  if (!options?.skipNoAppStateRetry && isActionTool(tool) && typeof args.app === 'string' && args.app.trim() && isNoAppStateError(result)) {
    const blocked = await checkUiTreeScanBlocked(
      [args.app],
      options?.uiTreeBlocklist ?? DEFAULT_UI_TREE_BLOCKLIST_APPS,
      deadlineMs,
      options?.signal,
    );
    if (blocked) {
      const hint = formatUiTreeAppBlockedMessage(blocked);
      if (result && typeof result === 'object' && !Array.isArray(result)) {
        const rec = result as Record<string, unknown>;
        const existing = Array.isArray(rec.content) ? rec.content : [];
        let attached = false;
        const nextContent = existing.map((item) => {
          if (!attached && item && typeof item === 'object' && !Array.isArray(item)
            && (item as { type?: unknown }).type === 'text'
            && typeof (item as { text?: unknown }).text === 'string') {
            attached = true;
            return { ...item, text: `${(item as { text: string }).text}\n${hint}` };
          }
          return item;
        });
        return { ...rec, content: attached ? nextContent : [{ type: 'text', text: hint }, ...existing] };
      }
      return result;
    }
    throwIfSignalAborted(options?.signal);
    remainingMsOrThrow(deadlineMs, 'open_computer_use_mcp_timeout');
    await callClientTool('get_app_state', { app: args.app, text_limit: 1_000, max_tree_nodes: 1_500, max_tree_depth: 80 });
    throwIfSignalAborted(options?.signal);
    remainingMsOrThrow(deadlineMs, 'open_computer_use_mcp_timeout');
    return await callClientTool(tool, args);
  }
  return result;
}

export function openComputerUseCallArgs(
  tool: string,
  argsJson: string,
  opts?: { skipAppStatePreload?: boolean },
): string[] {
  let args: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(argsJson);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
  } catch {
    args = null;
  }
  const helperTool = helperToolName(tool);
  const forwardedArgs = forwardedComputerUseArgs(tool, args);
  const forwardedJson = JSON.stringify(forwardedArgs);
  if (!opts?.skipAppStatePreload && isActionTool(tool) && typeof forwardedArgs?.app === 'string' && forwardedArgs.app.trim()) {
    return ['call', '--calls', JSON.stringify([
      { tool: 'get_app_state', args: { app: forwardedArgs.app, text_limit: 1_000, max_tree_nodes: 1_500, max_tree_depth: 80 } },
      { tool, args: forwardedArgs },
    ])];
  }
  return ['call', helperTool, '--args', forwardedJson];
}

export function openComputerUseEnv(tool: string, baseEnv: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv | undefined {
  if (platform === 'win32' && tool === 'type_text') {
    return { ...baseEnv, OPEN_COMPUTER_USE_WINDOWS_ALLOW_UIA_TEXT_FALLBACK: '1' };
  }
  if (platform === 'linux') {
    return resolveLinuxDesktopSessionEnv(baseEnv);
  }
  return undefined;
}

const ACTION_TOOLS: ReadonlySet<string> = new Set([
  'click',
  'perform_secondary_action',
  'scroll',
  'drag',
  'type_text',
  'press_key',
  'set_value',
]);

function isActionTool(tool: string): tool is Exclude<ComputerUseToolName, 'list_apps' | 'get_app_state' | 'accessibility_tree' | 'shell_session1'> {
  return ACTION_TOOLS.has(tool);
}

type ExecOutcome = {
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted?: boolean;
  errnoCode?: string;
  exitCode?: number | null;
  stdinDispatched?: boolean;
  error?: string;
};

export class DirectInputFailure extends Error {
  constructor(
    public readonly code: string,
    public readonly opts: {
      partialOrUncertain?: boolean;
      aborted?: boolean;
      timedOut?: boolean;
    } = {},
  ) {
    super(code);
    this.name = 'DirectInputFailure';
  }
}

let nodeDesktopExecTail: Promise<void> = Promise.resolve();

async function withNodeDesktopExecLock<T>(
  deadlineMs: number,
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  throwIfSignalAborted(signal);
  if (deadlineMs - Date.now() <= 0) {
    throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true });
  }
  const prev = nodeDesktopExecTail;
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  nodeDesktopExecTail = prev.then(() => current, () => current);
  try {
    const waitMs = deadlineMs - Date.now();
    if (waitMs <= 0) {
      throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await raceWithAbort(
        Promise.race([
          prev.catch(() => undefined),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true })),
              Math.max(1, waitMs),
            );
            timer.unref?.();
          }),
        ]),
        signal,
      );
    } finally {
      if (timer) clearTimeout(timer);
    }
    throwIfSignalAborted(signal);
    if (deadlineMs - Date.now() <= 0) {
      throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true });
    }
    return await fn();
  } finally {
    release();
  }
}

function mapExecFailureToSafeDirectCode(
  res: ExecOutcome,
  fallbackCode: string,
  signal?: AbortSignal,
): { code: string; aborted: boolean; timedOut: boolean } {
  if (res.aborted || signal?.aborted || res.error === 'aborted') {
    return { code: 'aborted', aborted: true, timedOut: false };
  }
  if (res.timedOut || res.error === TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED) {
    return { code: TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, aborted: false, timedOut: true };
  }
  if (res.errnoCode === 'ENOENT') {
    return { code: 'linux_keyboard_tool_missing', aborted: false, timedOut: false };
  }
  return { code: fallbackCode, aborted: false, timedOut: false };
}

function execFileBounded(
  file: string,
  args: string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<ExecOutcome> {
  if (signal?.aborted) {
    return Promise.resolve({ stdout: '', stderr: '', timedOut: false, aborted: true, error: 'aborted' });
  }
  return new Promise((resolve) => {
    execFile(file, args, {
      timeout: Math.max(1, timeoutMs),
      maxBuffer: OPEN_COMPUTER_USE_STDOUT_MAX_BYTES,
      windowsHide: true,
      encoding: 'utf8',
      ...(signal ? { signal } : {}),
      ...(env ? { env } : {}),
    }, (error, stdout, stderr) => {
      const anyErr = error as (NodeJS.ErrnoException & { killed?: boolean; signal?: string; code?: string | number }) | null;
      const aborted = Boolean(signal?.aborted || anyErr?.name === 'AbortError');
      const timedOut = !aborted && Boolean(anyErr?.killed || anyErr?.signal === 'SIGTERM' || anyErr?.code === 'ETIMEDOUT');
      resolve({
        stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
        stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
        timedOut,
        ...(aborted ? { aborted: true } : {}),
        ...(typeof anyErr?.code === 'string' ? { errnoCode: anyErr.code } : {}),
        ...(typeof anyErr?.code === 'number' ? { exitCode: anyErr.code } : {}),
        ...(anyErr ? { error: anyErr.message } : {}),
      });
    });
  });
}

function remainingStepTimeoutMs(deadlineMs?: number, signal?: AbortSignal): number {
  if (signal?.aborted) return 0;
  if (deadlineMs === undefined) return 10_000;
  return Math.min(Math.max(deadlineMs - Date.now(), 0), 10_000);
}

async function compressImageBase64WithMacSips(
  data: string,
  options: ComputerUseReturnOptions,
  ctx?: { deadlineMs?: number; signal?: AbortSignal },
): Promise<{ data: string; mimeType: string; truncated: boolean; abortedOrTimedOut?: boolean }> {
  const scratchDir = await mkdtemp(join(tmpdir(), 'imcodes-ocu-img-'));
  try {
    const step0 = remainingStepTimeoutMs(ctx?.deadlineMs, ctx?.signal);
    if (step0 <= 0) {
      return { data: '', mimeType: 'image/jpeg', truncated: true, abortedOrTimedOut: true };
    }
    const inputPath = join(scratchDir, 'in.png');
    await writeFile(inputPath, Buffer.from(data, 'base64'));
    const probeTimeout = remainingStepTimeoutMs(ctx?.deadlineMs, ctx?.signal);
    if (probeTimeout <= 0) {
      return { data: '', mimeType: 'image/jpeg', truncated: true, abortedOrTimedOut: true };
    }
    const widthProbe = await execFileBounded('/usr/bin/sips', ['-g', 'pixelWidth', inputPath], probeTimeout, undefined, ctx?.signal);
    if (widthProbe.timedOut) {
      return { data: '', mimeType: 'image/jpeg', truncated: true, abortedOrTimedOut: true };
    }
    const widthMatch = /pixelWidth:\s*(\d+)/u.exec(widthProbe.stdout);
    const currentWidth = widthMatch ? Number(widthMatch[1]) : undefined;

    const targetFmt = options.imageFormat === 'png' ? 'png' : 'jpeg';
    const webpDegraded = options.imageFormat === 'webp';
    const attempts: Array<{ fmt: 'jpeg' | 'png'; quality: number; maxWidth: number }> = targetFmt === 'png'
      ? [
          { fmt: 'png', quality: options.imageQuality, maxWidth: options.imageMaxWidth },
          { fmt: 'jpeg', quality: 45, maxWidth: Math.min(options.imageMaxWidth, 1280) },
        ]
      : [
          { fmt: 'jpeg', quality: options.imageQuality, maxWidth: options.imageMaxWidth },
          { fmt: 'jpeg', quality: Math.min(options.imageQuality, 40), maxWidth: Math.min(options.imageMaxWidth, 960) },
        ];

    let usedFallback = webpDegraded;
    for (const attempt of attempts) {
      const attemptTimeout = remainingStepTimeoutMs(ctx?.deadlineMs, ctx?.signal);
      if (attemptTimeout <= 0) {
        return { data: '', mimeType: 'image/jpeg', truncated: true, abortedOrTimedOut: true };
      }
      const outputPath = join(scratchDir, `out.${attempt.fmt === 'png' ? 'png' : 'jpg'}`);
      const sipsArgs: string[] = ['-s', 'format', attempt.fmt];
      if (attempt.fmt === 'jpeg') {
        sipsArgs.push('-s', 'formatOptions', String(attempt.quality));
      }
      if (currentWidth !== undefined && currentWidth > attempt.maxWidth) {
        sipsArgs.push('--resampleWidth', String(attempt.maxWidth));
      }
      sipsArgs.push(inputPath, '--out', outputPath);
      const runOut = await execFileBounded('/usr/bin/sips', sipsArgs, attemptTimeout, undefined, ctx?.signal);
      if (runOut.timedOut) {
        return { data: '', mimeType: 'image/jpeg', truncated: true, abortedOrTimedOut: true };
      }
      if (runOut.error) {
        usedFallback = true;
        continue;
      }
      const outB64 = (await readFile(outputPath)).toString('base64');
      if (utf8Bytes(outB64) <= COMPUTER_USE_MAX_IMAGE_BASE64_BYTES) {
        return {
          data: outB64,
          mimeType: attempt.fmt === 'png' ? 'image/png' : 'image/jpeg',
          truncated: usedFallback,
        };
      }
      usedFallback = true;
    }
    return { data: '', mimeType: 'image/jpeg', truncated: true };
  } finally {
    await rm(scratchDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function compressImageBase64(
  data: string,
  options: ComputerUseReturnOptions,
  ctx?: { deadlineMs?: number; signal?: AbortSignal },
): Promise<{ data: string; mimeType: string; truncated: boolean }> {
  throwIfSignalAborted(ctx?.signal);
  if (process.platform === 'win32') {
    const compressed = await compressImageBase64WithWindowsDrawing(data, options, ctx).catch((err) => {
      if (ctx?.signal?.aborted || (err instanceof Error && err.message === 'image_compress_aborted')) {
        throw new Error('aborted');
      }
      return null;
    });
    if (ctx?.signal?.aborted) throw new Error('aborted');
    if (compressed) {
      return { data: compressed.data, mimeType: compressed.mimeType, truncated: compressed.truncated };
    }
    if (ctx?.deadlineMs !== undefined && ctx.deadlineMs - Date.now() <= 0) {
      return { data: '', mimeType: 'image/png', truncated: true };
    }
  } else if (process.platform === 'darwin') {
    const compressed = await compressImageBase64WithMacSips(data, options, ctx).catch(() => null);
    if (ctx?.signal?.aborted) throw new Error('aborted');
    if (compressed) {
      return { data: compressed.data, mimeType: compressed.mimeType, truncated: compressed.truncated };
    }
    if (ctx?.deadlineMs !== undefined && ctx.deadlineMs - Date.now() <= 0) {
      return { data: '', mimeType: 'image/png', truncated: true };
    }
  }
  if (utf8Bytes(data) <= COMPUTER_USE_MAX_IMAGE_BASE64_BYTES) {
    const degradedFormat = options.explicitImageFormat !== undefined && options.explicitImageFormat !== 'png';
    return { data, mimeType: 'image/png', truncated: degradedFormat };
  }
  return { data: '', mimeType: 'image/png', truncated: true };
}


export function isFastWindowsCoordinatePointerActionForTest(
  tool: ComputerUseToolName,
  args: Record<string, unknown>,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'win32') return false;
  if (tool === 'click') {
    return parseFastCoordinateClickArgs(tool, args) !== null;
  }
  if (typeof args.app !== 'string' || !args.app.trim()) return false;
  if (tool === 'drag') {
    return typeof args.from_x === 'number'
      && Number.isFinite(args.from_x)
      && typeof args.from_y === 'number'
      && Number.isFinite(args.from_y)
      && typeof args.to_x === 'number'
      && Number.isFinite(args.to_x)
      && typeof args.to_y === 'number'
      && Number.isFinite(args.to_y);
  }
  return false;
}


type PendingFastPointerAction = {
  resolve: (ok: boolean) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  stdinWritten: boolean;
  onParsed?: (raw: Record<string, unknown>) => void;
};

const WINDOWS_FAST_POINTER_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$src = @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
public static class ImcodesFastPointer {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct HARDWAREINPUT { public uint uMsg; public ushort wParamL; public ushort wParamH; }
  [StructLayout(LayoutKind.Explicit)] public struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; [FieldOffset(0)] public HARDWAREINPUT hi; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public InputUnion u; }
  [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int awareness);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT Point);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, uint gaFlags);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLengthW(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, System.Text.StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint nInputs, [In] INPUT[] pInputs, int cbSize);
  const uint GA_ROOT = 2;
  const uint INPUT_MOUSE = 0;
  const uint INPUT_KEYBOARD = 1;
  const uint KEYEVENTF_KEYUP = 0x0002;
  const uint KEYEVENTF_UNICODE = 0x0004;
  const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
  const uint MOUSEEVENTF_LEFTUP = 0x0004;
  const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
  const uint MOUSEEVENTF_RIGHTUP = 0x0010;
  const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
  const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
  public class FastResult {
    public bool ok;
    public string code;
    public bool partial;
    public bool timedOut;
  }
  public class ForegroundResult {
    public bool ok;
    public string code;
    public string appB64;
    public string titleB64;
    public long windowId;
    public uint pid;
  }
  static uint _lastFgPid = 0;
  static string _lastFgAppB64 = "";
  public static ForegroundResult QueryForeground() {
    IntPtr hwnd = GetForegroundWindow();
    if (hwnd == IntPtr.Zero) {
      return new ForegroundResult { ok = true, code = "", appB64 = "", titleB64 = "", windowId = 0, pid = 0 };
    }
    uint pid = 0;
    GetWindowThreadProcessId(hwnd, out pid);
    string appB64 = "";
    if (pid != 0) {
      if (pid == _lastFgPid && !string.IsNullOrEmpty(_lastFgAppB64)) {
        appB64 = _lastFgAppB64;
      } else {
        try {
          Process proc = Process.GetProcessById((int)pid);
          if (proc != null && !string.IsNullOrEmpty(proc.ProcessName)) {
            appB64 = Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes(proc.ProcessName));
            _lastFgPid = pid;
            _lastFgAppB64 = appB64;
          }
        } catch {}
      }
    }
    string title = "";
    int len = GetWindowTextLengthW(hwnd);
    if (len > 0) {
      var sb = new System.Text.StringBuilder(len + 2);
      int got = GetWindowTextW(hwnd, sb, sb.Capacity);
      if (got > 0) title = sb.ToString(0, got);
    }
    return new ForegroundResult {
      ok = true,
      code = "",
      appB64 = appB64,
      titleB64 = Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes(title ?? "")),
      windowId = hwnd.ToInt64(),
      pid = pid
    };
  }
  static long ParseFastQueryForegroundId(string line) {
    if (string.IsNullOrEmpty(line) || line.Length > 256) return -1;
    if (line.IndexOf('{', 1) >= 0) return -1;
    if (line.IndexOf("\"action\":\"queryForeground\"", StringComparison.Ordinal) < 0 &&
        line.IndexOf("\"action\": \"queryForeground\"", StringComparison.Ordinal) < 0) {
      return -1;
    }
    int idIdx = line.IndexOf("\"id\"", StringComparison.Ordinal);
    if (idIdx < 0) return -1;
    int colon = line.IndexOf(':', idIdx + 4);
    if (colon < 0) return -1;
    int p = colon + 1;
    while (p < line.Length && (line[p] == ' ' || line[p] == '\t')) p++;
    if (p >= line.Length || line[p] < '0' || line[p] > '9') return -1;
    long val = 0;
    while (p < line.Length && line[p] >= '0' && line[p] <= '9') {
      val = val * 10 + (line[p] - '0');
      p++;
    }
    return val;
  }
  public static string NextNonForegroundCommandLine() {
    string line;
    while ((line = Console.In.ReadLine()) != null) {
      long fastId = ParseFastQueryForegroundId(line);
      if (fastId >= 0) {
        ForegroundResult fg = QueryForeground();
        var sb = new System.Text.StringBuilder(256);
        sb.Append("{\"id\":").Append(fastId)
          .Append(",\"ok\":").Append(fg.ok ? "true" : "false")
          .Append(",\"code\":\"\",\"appB64\":\"").Append(fg.appB64 ?? "")
          .Append("\",\"titleB64\":\"").Append(fg.titleB64 ?? "")
          .Append("\",\"windowId\":").Append(fg.windowId)
          .Append(",\"pid\":").Append(fg.pid).Append('}');
        Console.Out.WriteLine(sb.ToString());
        Console.Out.Flush();
        continue;
      }
      return line;
    }
    return null;
  }
  static FastResult MakeErr(string code, bool partial, bool timedOut) {
    return new FastResult { ok = false, code = code ?? "", partial = partial, timedOut = timedOut };
  }
  static FastResult CheckBudget(Stopwatch sw, int timeoutMs, bool dispatchedAny) {
    if (timeoutMs > 0 && sw.ElapsedMilliseconds >= timeoutMs) {
      return MakeErr(dispatchedAny ? "direct_input_partial_delivery" : "windows_not_dispatched:deadline_exceeded", dispatchedAny, true);
    }
    return null;
  }
  static FastResult Flush(List<INPUT> batch, Stopwatch sw, int timeoutMs, ref bool dispatchedAny) {
    if (batch.Count == 0) return null;
    FastResult b = CheckBudget(sw, timeoutMs, dispatchedAny);
    if (b != null) return b;
    INPUT[] arr = batch.ToArray();
    uint sent = SendInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(INPUT)));
    if (sent > 0) dispatchedAny = true;
    if (sent != arr.Length) {
      int err = Marshal.GetLastWin32Error();
      return MakeErr(dispatchedAny ? "direct_input_partial_delivery" : ("windows_not_dispatched:sendinput_" + err), dispatchedAny, false);
    }
    batch.Clear();
    return null;
  }
  static FastResult PushVk(List<INPUT> batch, ushort vk, Stopwatch sw, int timeoutMs, ref bool dispatchedAny) {
    var down = new INPUT { type = INPUT_KEYBOARD };
    down.u.ki = new KEYBDINPUT { wVk = vk, wScan = 0, dwFlags = 0 };
    var up = new INPUT { type = INPUT_KEYBOARD };
    up.u.ki = new KEYBDINPUT { wVk = vk, wScan = 0, dwFlags = KEYEVENTF_KEYUP };
    batch.Add(down);
    batch.Add(up);
    if (batch.Count >= 128) return Flush(batch, sw, timeoutMs, ref dispatchedAny);
    return null;
  }
  static FastResult PushUnicode(List<INPUT> batch, string s, Stopwatch sw, int timeoutMs, ref bool dispatchedAny) {
    for (int i = 0; i < s.Length; i++) {
      ushort unit = (ushort)s[i];
      var down = new INPUT { type = INPUT_KEYBOARD };
      down.u.ki = new KEYBDINPUT { wVk = 0, wScan = unit, dwFlags = KEYEVENTF_UNICODE };
      var up = new INPUT { type = INPUT_KEYBOARD };
      up.u.ki = new KEYBDINPUT { wVk = 0, wScan = unit, dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP };
      batch.Add(down);
      batch.Add(up);
      if (batch.Count >= 128) {
        FastResult f = Flush(batch, sw, timeoutMs, ref dispatchedAny);
        if (f != null) return f;
      }
    }
    return null;
  }
  public static FastResult SendSegments(string[] kinds, string[] textB64s, int timeoutMs) {
    Stopwatch sw = Stopwatch.StartNew();
    bool dispatchedAny = false;
    var batch = new List<INPUT>(128);
    for (int i = 0; i < kinds.Length; i++) {
      FastResult b = CheckBudget(sw, timeoutMs, dispatchedAny);
      if (b != null) return b;
      string k = kinds[i];
      FastResult stepErr = null;
      if (k == "tab") stepErr = PushVk(batch, 0x09, sw, timeoutMs, ref dispatchedAny);
      else if (k == "return") stepErr = PushVk(batch, 0x0D, sw, timeoutMs, ref dispatchedAny);
      else {
        byte[] raw = Convert.FromBase64String(textB64s[i]);
        string decoded = System.Text.Encoding.UTF8.GetString(raw);
        if (!string.IsNullOrEmpty(decoded)) stepErr = PushUnicode(batch, decoded, sw, timeoutMs, ref dispatchedAny);
      }
      if (stepErr != null) return stepErr;
      FastResult f = Flush(batch, sw, timeoutMs, ref dispatchedAny);
      if (f != null) return f;
    }
    FastResult tail = Flush(batch, sw, timeoutMs, ref dispatchedAny);
    if (tail != null) return tail;
    return new FastResult { ok = true, code = "", partial = false, timedOut = false };
  }
  public static bool VerifyHitTarget(IntPtr targetHwnd, int screenX, int screenY) {
    if (!IsWindowVisible(targetHwnd) || IsIconic(targetHwnd)) return false;
    IntPtr hit = WindowFromPoint(new POINT { X = screenX, Y = screenY });
    if (hit == IntPtr.Zero) return false;
    IntPtr root = GetAncestor(hit, GA_ROOT);
    return hit == targetHwnd || root == targetHwnd;
  }
  public static FastResult ClickCoordinate(IntPtr targetHwnd, double relX, double relY, string button, int clickCount, bool smooth, int timeoutMs) {
    Stopwatch sw = Stopwatch.StartNew();
    bool dispatchedAny = false;
    FastResult b0 = CheckBudget(sw, timeoutMs, dispatchedAny);
    if (b0 != null) return b0;
    if (!IsWindowVisible(targetHwnd) || IsIconic(targetHwnd)) {
      return MakeErr("windows_not_dispatched:window_not_visible", false, false);
    }
    RECT r;
    if (!GetWindowRect(targetHwnd, out r)) {
      return MakeErr("windows_not_dispatched:get_window_rect_failed", false, false);
    }
    int width = r.Right - r.Left;
    int height = r.Bottom - r.Top;
    if (width <= 0 || height <= 0 || relX < 0 || relY < 0 || relX > width || relY > height) {
      return MakeErr("windows_not_dispatched:coords_out_of_window", false, false);
    }
    int screenX = r.Left + (int)Math.Round(relX);
    int screenY = r.Top + (int)Math.Round(relY);
    if (!SetForegroundWindow(targetHwnd)) {
      IntPtr fg = GetForegroundWindow();
      IntPtr fgRoot = fg != IntPtr.Zero ? GetAncestor(fg, GA_ROOT) : IntPtr.Zero;
      if (fg != targetHwnd && fgRoot != targetHwnd) {
        return MakeErr("windows_not_dispatched:set_foreground_failed", false, false);
      }
    }
    Thread.Sleep(15);
    FastResult b1 = CheckBudget(sw, timeoutMs, dispatchedAny);
    if (b1 != null) return b1;
    if (!VerifyHitTarget(targetHwnd, screenX, screenY)) {
      return MakeErr("windows_not_dispatched:window_occluded", false, false);
    }
    if (smooth) {
      POINT cur;
      if (GetCursorPos(out cur)) {
        int steps = 12;
        int availMs = timeoutMs > 0 ? Math.Max(0, timeoutMs - (int)sw.ElapsedMilliseconds - 30) : 160;
        int totalGlideMs = Math.Min(160, availMs);
        int stepDelay = steps > 0 ? Math.Max(1, totalGlideMs / steps) : 0;
        if (totalGlideMs >= steps) {
          for (int s = 1; s < steps; s++) {
            FastResult bg = CheckBudget(sw, timeoutMs, dispatchedAny);
            if (bg != null) return bg;
            int gx = cur.X + (int)Math.Round((screenX - cur.X) * ((double)s / steps));
            int gy = cur.Y + (int)Math.Round((screenY - cur.Y) * ((double)s / steps));
            SetCursorPos(gx, gy);
            Thread.Sleep(stepDelay);
          }
        }
      }
    }
    FastResult b2 = CheckBudget(sw, timeoutMs, dispatchedAny);
    if (b2 != null) return b2;
    if (!SetCursorPos(screenX, screenY)) {
      return MakeErr("windows_not_dispatched:set_cursor_pos_failed", false, false);
    }
    if (!VerifyHitTarget(targetHwnd, screenX, screenY)) {
      return MakeErr("windows_not_dispatched:window_occluded", false, false);
    }
    uint downFlag = MOUSEEVENTF_LEFTDOWN;
    uint upFlag = MOUSEEVENTF_LEFTUP;
    if (button == "right") { downFlag = MOUSEEVENTF_RIGHTDOWN; upFlag = MOUSEEVENTF_RIGHTUP; }
    else if (button == "middle") { downFlag = MOUSEEVENTF_MIDDLEDOWN; upFlag = MOUSEEVENTF_MIDDLEUP; }
    int count = Math.Min(Math.Max(clickCount, 1), 3);
    int cb = Marshal.SizeOf(typeof(INPUT));
    for (int i = 0; i < count; i++) {
      FastResult bi = CheckBudget(sw, timeoutMs, dispatchedAny);
      if (bi != null) return bi;
      INPUT[] pair = new INPUT[2];
      pair[0] = new INPUT { type = INPUT_MOUSE, u = new InputUnion { mi = new MOUSEINPUT { dwFlags = downFlag } } };
      pair[1] = new INPUT { type = INPUT_MOUSE, u = new InputUnion { mi = new MOUSEINPUT { dwFlags = upFlag } } };
      uint sent = SendInput(2, pair, cb);
      if (sent > 0) dispatchedAny = true;
      if (sent != 2) {
        int err = Marshal.GetLastWin32Error();
        return MakeErr(dispatchedAny ? "direct_input_partial_delivery" : ("windows_not_dispatched:mouse_sendinput_" + err), dispatchedAny, false);
      }
    }
    return new FastResult { ok = true, code = "", partial = false, timedOut = false };
  }
}
'@
Add-Type -TypeDefinition $src
# OCU's Windows accessibility frames and screenshots use physical pixels.
# Opt into per-monitor DPI coordinates before the first Win32 geometry call so
# a non-zero window origin and the local OCU frame stay in the same space.
try { [void][ImcodesFastPointer]::SetProcessDpiAwareness(2) } catch {}
[Console]::Out.WriteLine('{"ready":true}')
while (($line = [ImcodesFastPointer]::NextNonForegroundCommandLine()) -ne $null) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $payload = $null
  $dragDispatched = $false
  try {
    $payload = $line | ConvertFrom-Json
    $id = [int]$payload.id
    $reqTimeoutMs = if ($null -ne $payload.timeoutMs) { [int]$payload.timeoutMs } else { 0 }
    if ([string]$payload.action -eq 'queryForeground') {
      $fg = [ImcodesFastPointer]::QueryForeground()
      [Console]::Out.WriteLine(([pscustomobject]@{ id = $id; ok = [bool]$fg.ok; code = [string]$fg.code; appB64 = [string]$fg.appB64; titleB64 = [string]$fg.titleB64; windowId = [long]$fg.windowId; pid = [uint32]$fg.pid } | ConvertTo-Json -Compress))
      continue
    }
    if ([string]$payload.action -eq 'typeText') {
      $kinds = @()
      $b64s = @()
      foreach ($seg in $payload.segments) {
        $kinds += [string]$seg.kind
        $b64s += [string]($seg.b64)
      }
      if ($kinds.Length -gt 0) {
        $res = [ImcodesFastPointer]::SendSegments([string[]]$kinds, [string[]]$b64s, $reqTimeoutMs)
        [Console]::Out.WriteLine(([pscustomobject]@{ id = $id; ok = [bool]$res.ok; code = [string]$res.code; partial = [bool]$res.partial; timedOut = [bool]$res.timedOut } | ConvertTo-Json -Compress))
      } else {
        [Console]::Out.WriteLine(([pscustomobject]@{ id = $id; ok = $true; code = ''; partial = $false; timedOut = $false } | ConvertTo-Json -Compress))
      }
      continue
    }
    $app = [string]$payload.app
    $processName = [System.IO.Path]::GetFileNameWithoutExtension($app)
    $windows = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 }
    $p = $windows | Where-Object { $_.ProcessName -ieq $processName } | Select-Object -First 1
    if ($null -eq $p) { $p = $windows | Where-Object { $_.MainWindowTitle -like "*$app*" } | Select-Object -First 1 }
    if ($null -eq $p) {
      [Console]::Out.WriteLine(([pscustomobject]@{ id = $id; ok = $false; code = 'windows_not_dispatched:window_not_found'; partial = $false; timedOut = $false } | ConvertTo-Json -Compress))
      continue
    }
    if ([string]$payload.action -eq 'drag') {
      $sw = [System.Diagnostics.Stopwatch]::StartNew()
      $r = New-Object ImcodesFastPointer+RECT
      if (-not [ImcodesFastPointer]::GetWindowRect($p.MainWindowHandle, [ref]$r)) {
        [Console]::Out.WriteLine(([pscustomobject]@{ id = $id; ok = $false; code = 'windows_not_dispatched:get_window_rect_failed'; partial = $false; timedOut = $false } | ConvertTo-Json -Compress))
        continue
      }
      [ImcodesFastPointer]::SetForegroundWindow($p.MainWindowHandle) | Out-Null
      Start-Sleep -Milliseconds 20
      $fromX = $r.Left + [int][Math]::Round([double]$payload.fromX)
      $fromY = $r.Top + [int][Math]::Round([double]$payload.fromY)
      $toX = $r.Left + [int][Math]::Round([double]$payload.toX)
      $toY = $r.Top + [int][Math]::Round([double]$payload.toY)
      if (-not [ImcodesFastPointer]::SetCursorPos($fromX, $fromY)) {
        [Console]::Out.WriteLine(([pscustomobject]@{ id = $id; ok = $false; code = 'windows_not_dispatched:set_cursor_pos_failed'; partial = $false; timedOut = $false } | ConvertTo-Json -Compress))
        continue
      }
      Start-Sleep -Milliseconds 100
      $dragging = $false
      $dragTimedOut = $false
      try {
        [ImcodesFastPointer]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
        $dragging = $true
        $dragDispatched = $true
        Start-Sleep -Milliseconds 150
        $durationMs = [int]$payload.durationMs
        $steps = [int][Math]::Min(240, [Math]::Max(4, [Math]::Round($durationMs / 30)))
        $stepDelayMs = [int][Math]::Max(1, [Math]::Round($durationMs / $steps))
        for ($i = 1; $i -le $steps; $i++) {
          if ($reqTimeoutMs -gt 0 -and $sw.ElapsedMilliseconds -ge $reqTimeoutMs) {
            $dragTimedOut = $true
            break
          }
          $x = [int][Math]::Round($fromX + (($toX - $fromX) * $i / $steps))
          $y = [int][Math]::Round($fromY + (($toY - $fromY) * $i / $steps))
          [ImcodesFastPointer]::SetCursorPos($x, $y) | Out-Null
          Start-Sleep -Milliseconds $stepDelayMs
        }
        if (-not $dragTimedOut) { Start-Sleep -Milliseconds 250 }
      } finally {
        if ($dragging) { [ImcodesFastPointer]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero) }
      }
      if ($dragTimedOut) {
        [Console]::Out.WriteLine(([pscustomobject]@{ id = $id; ok = $false; code = 'direct_input_partial_delivery'; partial = $true; timedOut = $true } | ConvertTo-Json -Compress))
      } else {
        [Console]::Out.WriteLine(([pscustomobject]@{ id = $id; ok = $true; code = ''; partial = $false; timedOut = $false } | ConvertTo-Json -Compress))
      }
    } else {
      $smooth = [bool]($payload.smooth -eq $true)
      $res = [ImcodesFastPointer]::ClickCoordinate($p.MainWindowHandle, [double]$payload.x, [double]$payload.y, [string]$payload.button, [int]$payload.clickCount, $smooth, $reqTimeoutMs)
      [Console]::Out.WriteLine(([pscustomobject]@{ id = $id; ok = [bool]$res.ok; code = [string]$res.code; partial = [bool]$res.partial; timedOut = [bool]$res.timedOut } | ConvertTo-Json -Compress))
    }
  } catch {
    $ex = $_.Exception
    while ($null -ne $ex.InnerException) { $ex = $ex.InnerException }
    $msg = [string]$ex.Message
    $isPartial = $dragDispatched -or ($msg -eq 'direct_input_partial_delivery') -or ($msg -like '*direct_input_partial_delivery*')
    $isTimedOut = ($msg -like '*deadline_exceeded*')
    $code = if ($isPartial) { 'direct_input_partial_delivery' } elseif ($isTimedOut) { 'windows_not_dispatched:deadline_exceeded' } elseif (-not [string]::IsNullOrWhiteSpace($msg)) { $msg } else { 'windows_fast_input_exception' }
    $outId = if ($null -ne $payload -and $null -ne $payload.id) { [int]$payload.id } else { -1 }
    [Console]::Out.WriteLine(([pscustomobject]@{ id = $outId; ok = $false; code = $code; partial = $isPartial; timedOut = $isTimedOut } | ConvertTo-Json -Compress))
  }
}
`;

const WINDOWS_FAST_POINTER_BOOTSTRAP_PS =
  '[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);$b=[Console]::In.ReadLine();if([string]::IsNullOrWhiteSpace($b)){exit 1};&([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b))))';

export function encodePowerShellEncodedCommandForTest(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

export function getWindowsFastPointerScriptForTest(): string {
  return WINDOWS_FAST_POINTER_SCRIPT;
}

export function buildWindowsFastPointerLaunchSpecForTest(): { args: string[]; bootstrapLine: string } {
  return {
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      encodePowerShellEncodedCommandForTest(WINDOWS_FAST_POINTER_BOOTSTRAP_PS),
    ],
    bootstrapLine: `${Buffer.from(WINDOWS_FAST_POINTER_SCRIPT, 'utf8').toString('base64')}\n`,
  };
}

let windowsFastPointerSpawnOverrideForTest: typeof spawn | null = null;

export function setWindowsFastPointerSpawnOverrideForTest(fn: typeof spawn | null): void {
  if (!process.env.VITEST) throw new Error('test_only_hook');
  windowsFastPointerSpawnOverrideForTest = fn;
}

export async function runFastWindowsPointerTypeTextViaSpawnForTest(
  text: string,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!process.env.VITEST) throw new Error('test_only_hook');
  const client = new FastWindowsPointerClient();
  try {
    return await client.typeText(text, deadlineMs, signal);
  } finally {
    client.close();
  }
}

class FastWindowsPointerClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = '';
  private nextId = 1;
  private pending = new Map<number, PendingFastPointerAction>();
  private starting: Promise<void> | null = null;

  async click(args: Record<string, unknown>, deadlineMs: number, signal?: AbortSignal): Promise<boolean> {
    throwIfSignalAborted(signal);
    if (deadlineMs - Date.now() <= 0) {
      throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true });
    }
    await this.ensureStarted(deadlineMs, signal);
    const clickCountRaw = typeof args.click_count === 'number' ? args.click_count : args.clicks;
    return await this.request({
      action: 'click',
      app: args.app,
      x: args.x,
      y: args.y,
      button: typeof args.mouse_button === 'string' ? args.mouse_button : (typeof args.button === 'string' ? args.button : 'left'),
      clickCount: typeof clickCountRaw === 'number' && Number.isFinite(clickCountRaw)
        ? Math.min(Math.max(Math.round(clickCountRaw), 1), 3)
        : 1,
      smooth: args.smooth === true,
    }, deadlineMs, signal);
  }

  async drag(args: Record<string, unknown>, deadlineMs: number, signal?: AbortSignal): Promise<boolean> {
    throwIfSignalAborted(signal);
    if (deadlineMs - Date.now() <= 0) {
      throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true });
    }
    await this.ensureStarted(deadlineMs, signal);
    return await this.request({
      action: 'drag',
      app: args.app,
      fromX: args.from_x,
      fromY: args.from_y,
      toX: args.to_x,
      toY: args.to_y,
      durationMs: typeof args.duration_ms === 'number' ? args.duration_ms : 500,
    }, deadlineMs, signal);
  }

  async typeText(text: string, deadlineMs: number, signal?: AbortSignal): Promise<boolean> {
    if (!text) return true;
    throwIfSignalAborted(signal);
    if (deadlineMs - Date.now() <= 0) {
      throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true });
    }
    const segments = tokenizeKeyboardTextSegments(text).map((seg) => {
      if (seg.kind === 'tab') return { kind: 'tab', b64: '' };
      if (seg.kind === 'return') return { kind: 'return', b64: '' };
      return { kind: 'text', b64: Buffer.from(seg.text, 'utf8').toString('base64') };
    });
    if (segments.length === 0) return true;
    await this.ensureStarted(deadlineMs, signal);
    return await this.request({ action: 'typeText', segments }, deadlineMs, signal);
  }

  async queryForeground(deadlineMs: number, signal?: AbortSignal): Promise<ForegroundContext | null> {
    throwIfSignalAborted(signal);
    if (deadlineMs - Date.now() <= 0) {
      throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true });
    }
    await this.ensureStarted(deadlineMs, signal);
    let result: ForegroundContext | null = null;
    await this.request(
      { action: 'queryForeground' },
      deadlineMs,
      signal,
      (raw) => {
        result = parseFastWindowsForegroundObject(raw);
      },
    );
    return result;
  }

  close(): void {
    this.rejectAll(new DirectInputFailure('fast_pointer_helper_closed', { partialOrUncertain: false }));
    this.child?.kill();
    this.child = null;
    this.buffer = '';
    this.starting = null;
  }

  private async ensureStarted(deadlineMs: number, signal?: AbortSignal): Promise<void> {
    throwIfSignalAborted(signal);
    const rem = deadlineMs - Date.now();
    if (rem <= 0) {
      throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true });
    }
    if (this.child && !this.child.killed && this.child.exitCode === null) return;
    if (!this.starting) {
      this.starting = this.start(deadlineMs).finally(() => {
        this.starting = null;
      });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await raceWithAbort(
        Promise.race([
          this.starting,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true })),
              Math.max(1, rem),
            );
            timer.unref?.();
          }),
        ]),
        signal,
        () => {
          this.close();
        },
      );
    } catch (err) {
      this.close();
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
    throwIfSignalAborted(signal);
    if (deadlineMs - Date.now() <= 0) {
      throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true });
    }
  }

  private async start(deadlineMs: number): Promise<void> {
    this.close();
    const rem = deadlineMs - Date.now();
    if (rem <= 0) {
      throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true });
    }
    const launch = buildWindowsFastPointerLaunchSpecForTest();
    const spawnFn = windowsFastPointerSpawnOverrideForTest ?? spawn;
    const child = spawnFn('powershell.exe', launch.args, {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    let bootstrapPhaseActive = true;
    let onBootstrapStdinError: (() => void) | null = null;
    const handlePipeStdinError = (err: Error) => {
      if (bootstrapPhaseActive && onBootstrapStdinError) {
        onBootstrapStdinError();
        return;
      }
      if (this.child === child) {
        this.child = null;
        try {
          child.kill();
        } catch {
          /* best effort */
        }
      }
      this.rejectAll(new DirectInputFailure(`fast_pointer_stdin_error:${err.message || 'pipe_error'}`, { partialOrUncertain: false }));
    };
    if (child.stdin && typeof child.stdin.on === 'function') {
      child.stdin.on('error', (err) => handlePipeStdinError(err instanceof Error ? err : new Error(String(err))));
    }
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.onStdout(String(chunk)));
    child.stderr.on('data', () => {});
    child.on('error', () => {
      if (this.child === child) this.child = null;
      this.rejectAll(new DirectInputFailure('fast_pointer_helper_spawn_failed'));
    });
    child.on('exit', (code, sig) => {
      if (this.child === child) this.child = null;
      this.rejectAll(new DirectInputFailure(`fast_pointer_helper_exited:${code ?? sig ?? 'unknown'}`));
    });
    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const waitMs = Math.min(Math.max(1, deadlineMs - Date.now()), 5_000);
        const failBootstrap = (error: DirectInputFailure) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (this.child === child) this.child = null;
          try {
            child.kill();
          } catch {
            /* best effort */
          }
          reject(error);
        };
        onBootstrapStdinError = () => failBootstrap(new DirectInputFailure('fast_pointer_helper_bootstrap_write_failed', { partialOrUncertain: false }));
        const timer = setTimeout(() => {
          failBootstrap(new DirectInputFailure('fast_pointer_helper_ready_timeout', { partialOrUncertain: false, timedOut: true }));
        }, waitMs);
        timer.unref?.();
        const onReady = (chunk: string) => {
          if (!chunk.includes('"ready":true')) return;
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        };
        const onError = () => failBootstrap(new DirectInputFailure('fast_pointer_helper_spawn_failed', { partialOrUncertain: false }));
        const onExit = (code: number | null, sig: NodeJS.Signals | null) => {
          failBootstrap(new DirectInputFailure(`fast_pointer_helper_exited:${code ?? sig ?? 'unknown'}`, { partialOrUncertain: false }));
        };
        const cleanup = () => {
          clearTimeout(timer);
          child.stdout.off('data', onReady);
          child.off('error', onError);
          child.off('exit', onExit);
        };
        child.stdout.on('data', onReady);
        child.once('error', onError);
        child.once('exit', onExit);
        if (!child.stdin) {
          failBootstrap(new DirectInputFailure('fast_pointer_helper_stdin_missing', { partialOrUncertain: false }));
          return;
        }
        try {
          child.stdin.write(launch.bootstrapLine, 'utf8', (err) => {
            if (err) {
              failBootstrap(new DirectInputFailure('fast_pointer_helper_bootstrap_write_failed', { partialOrUncertain: false }));
            }
          });
        } catch {
          failBootstrap(new DirectInputFailure('fast_pointer_helper_bootstrap_write_failed', { partialOrUncertain: false }));
        }
      });
    } finally {
      bootstrapPhaseActive = false;
      onBootstrapStdinError = null;
    }
  }

  private request(
    payload: Record<string, unknown>,
    deadlineMs: number,
    signal?: AbortSignal,
    onParsed?: (raw: Record<string, unknown>) => void,
  ): Promise<boolean> {
    if (signal?.aborted) {
      return Promise.reject(new DirectInputFailure('aborted', { aborted: true }));
    }
    const rem = deadlineMs - Date.now();
    if (rem <= 0) {
      return Promise.reject(new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true }));
    }
    const child = this.child;
    if (!child || child.killed || child.exitCode !== null) {
      return Promise.reject(new DirectInputFailure('fast_pointer_helper_not_running'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        if (onAbort && signal) signal.removeEventListener('abort', onAbort);
      };
      const entry: PendingFastPointerAction = {
        resolve: (ok) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(ok);
        },
        reject: (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
        timer: setTimeout(() => {
          this.pending.delete(id);
          const partial = entry.stdinWritten;
          this.child?.kill();
          this.child = null;
          entry.reject(new DirectInputFailure(
            partial ? DIRECT_INPUT_PARTIAL_DELIVERY_ERROR : TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED,
            { partialOrUncertain: partial, timedOut: true },
          ));
        }, Math.max(1, rem)),
        stdinWritten: false,
        onParsed,
      };
      entry.timer.unref?.();
      const onAbort = () => {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        const partial = entry.stdinWritten;
        this.child?.kill();
        this.child = null;
        entry.reject(new DirectInputFailure(
          partial ? DIRECT_INPUT_PARTIAL_DELIVERY_ERROR : 'aborted',
          { partialOrUncertain: partial, aborted: true },
        ));
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, entry);
      if (signal?.aborted || deadlineMs - Date.now() <= 0) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        if (signal?.aborted) entry.reject(new DirectInputFailure('aborted', { aborted: true }));
        else entry.reject(new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true }));
        return;
      }
      let syncWriteFailed = false;
      let syncWriteDone = false;
      try {
        child.stdin.write(
          `${JSON.stringify({ id, timeoutMs: Math.max(1, deadlineMs - Date.now()), ...payload })}\n`,
          'utf8',
          (err) => {
            if (!err) return;
            if (!syncWriteDone) {
              syncWriteFailed = true;
              clearTimeout(entry.timer);
              this.pending.delete(id);
              entry.reject(new DirectInputFailure('fast_pointer_stdin_write_failed', { partialOrUncertain: false }));
              return;
            }
            if (this.child === child) {
              this.child = null;
              try {
                child.kill();
              } catch {
                /* best effort */
              }
            }
            this.rejectAll(new DirectInputFailure(DIRECT_INPUT_PARTIAL_DELIVERY_ERROR, { partialOrUncertain: true }));
          },
        );
        syncWriteDone = true;
        if (!syncWriteFailed) {
          entry.stdinWritten = true;
        }
      } catch {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(new DirectInputFailure('fast_pointer_stdin_write_failed', { partialOrUncertain: false }));
      }
    });
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf('\n');
      if (newline < 0) return;
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      const parsed = parseFastWindowsPointerResponseForTest(line);
      if (!parsed) continue;
      const pending = this.pending.get(parsed.id);
      if (!pending) continue;
      clearTimeout(pending.timer);
      this.pending.delete(parsed.id);
      if (parsed.ok) {
        if (pending.onParsed) {
          try {
            pending.onParsed(JSON.parse(line) as Record<string, unknown>);
          } catch {
            // ignore parse error
          }
        }
        pending.resolve(true);
      } else if (parsed.partial || parsed.code === DIRECT_INPUT_PARTIAL_DELIVERY_ERROR) {
        pending.reject(new DirectInputFailure(DIRECT_INPUT_PARTIAL_DELIVERY_ERROR, { partialOrUncertain: true, timedOut: parsed.timedOut }));
      } else if (parsed.timedOut) {
        pending.reject(new DirectInputFailure(parsed.code || TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { partialOrUncertain: false, timedOut: true }));
      } else {
        pending.reject(new DirectInputFailure(parsed.code || 'fast_pointer_action_failed', { partialOrUncertain: false }));
      }
    }
  }

  private rejectAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      if (pending.stdinWritten) {
        pending.reject(new DirectInputFailure(DIRECT_INPUT_PARTIAL_DELIVERY_ERROR, { partialOrUncertain: true }));
      } else {
        pending.reject(error);
      }
      this.pending.delete(id);
    }
  }
}

function decodeUtf8Base64NonEmpty(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const decoded = Buffer.from(trimmed, 'base64').toString('utf8').trim();
    return decoded || undefined;
  } catch {
    return undefined;
  }
}

function parseFastWindowsForegroundObject(raw: Record<string, unknown>): ForegroundContext | null {
  const windowIdRaw = typeof raw.windowId === 'number' && Number.isFinite(raw.windowId) && raw.windowId > 0
    ? Math.trunc(raw.windowId)
    : undefined;
  const app = decodeUtf8Base64NonEmpty(raw.appB64);
  const windowTitle = decodeUtf8Base64NonEmpty(raw.titleB64);
  if (!app && windowIdRaw === undefined && !windowTitle) return null;
  return {
    ...(app ? { app } : {}),
    ...(windowTitle ? { windowTitle } : {}),
    ...(windowIdRaw !== undefined ? { windowId: windowIdRaw } : {}),
  };
}

export function parseFastWindowsForegroundResponseForTest(line: string): ForegroundContext | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.includes('"ready":true')) return null;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed.ok !== true) return null;
    return parseFastWindowsForegroundObject(parsed);
  } catch {
    return null;
  }
}

export function parseFastWindowsPointerResponseForTest(line: string): {
  id: number;
  ok: boolean;
  code: string;
  partial: boolean;
  timedOut: boolean;
} | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.includes('"ready":true')) return null;
  let raw: { id?: unknown; ok?: unknown; code?: unknown; error?: unknown; partial?: unknown; timedOut?: unknown };
  try {
    raw = JSON.parse(trimmed) as { id?: unknown; ok?: unknown; code?: unknown; error?: unknown; partial?: unknown; timedOut?: unknown };
  } catch {
    return null;
  }
  if (typeof raw.id !== 'number') return null;
  const ok = raw.ok === true;
  const rawCode = typeof raw.code === 'string' && raw.code.trim()
    ? raw.code.trim()
    : (typeof raw.error === 'string' ? raw.error.trim() : '');
  const partial = !ok && (
    raw.partial === true
    || rawCode === DIRECT_INPUT_PARTIAL_DELIVERY_ERROR
    || rawCode.includes(DIRECT_INPUT_PARTIAL_DELIVERY_ERROR)
  );
  const timedOut = !ok && (raw.timedOut === true || rawCode.includes(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED));
  return {
    id: raw.id,
    ok,
    code: partial ? DIRECT_INPUT_PARTIAL_DELIVERY_ERROR : (rawCode || (ok ? '' : 'fast_pointer_action_failed')),
    partial,
    timedOut,
  };
}

let fastPointerClient: FastWindowsPointerClient | null = null;

function runFastWindowsCoordinatePointerAction(
  tool: 'click' | 'drag' | 'type_text',
  args: Record<string, unknown>,
  deadlineMsOrTimeout: number,
  signal?: AbortSignal,
  isAbsoluteDeadline = false,
): Promise<boolean> {
  if (signal?.aborted) return Promise.reject(new DirectInputFailure('aborted', { aborted: true }));
  const deadlineMs = isAbsoluteDeadline ? deadlineMsOrTimeout : (Date.now() + deadlineMsOrTimeout);
  if (deadlineMs - Date.now() <= 0) {
    return Promise.reject(new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true }));
  }
  fastPointerClient ??= new FastWindowsPointerClient();
  if (tool === 'drag') return fastPointerClient.drag(args, deadlineMs, signal);
  if (tool === 'type_text') return fastPointerClient.typeText(String(args.text ?? ''), deadlineMs, signal);
  return fastPointerClient.click(args, deadlineMs, signal);
}

function execFileWithStdinBounded(
  file: string,
  args: string[],
  stdinText: string,
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<ExecOutcome> {
  if (signal?.aborted) {
    return Promise.resolve({ stdout: '', stderr: '', timedOut: false, aborted: true, stdinDispatched: false, error: 'aborted' });
  }
  if (timeoutMs <= 0) {
    return Promise.resolve({ stdout: '', stderr: '', timedOut: true, aborted: false, stdinDispatched: false, error: TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED });
  }
  return new Promise((resolveOutcome) => {
    let settled = false;
    let stdinDispatched = false;
    const child = spawn(file, args, {
      env: env ?? process.env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    attachPipeStdinErrorHandler(child.stdin, (err) => finish(err.message));
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let exitCode: number | null = null;
    let errnoCode: string | undefined;
    const finish = (err?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolveOutcome({
        stdout,
        stderr,
        timedOut,
        aborted,
        exitCode,
        ...(errnoCode ? { errnoCode } : {}),
        stdinDispatched,
        ...(err ? { error: err } : {}),
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
      finish(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED);
    }, Math.max(1, timeoutMs));
    timer.unref?.();
    const onAbort = () => {
      aborted = true;
      child.kill('SIGKILL');
      finish('aborted');
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { if (stdout.length < 64 * 1024) stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { if (stderr.length < 64 * 1024) stderr += String(chunk); });
    child.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      if (typeof code === 'string') errnoCode = code;
      finish(err.message);
    });
    child.on('close', (code) => {
      exitCode = code;
      if (code === 0) finish();
      else finish(`exit:${code ?? -1}`);
    });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    try {
      stdinDispatched = true;
      child.stdin.end(stdinText, 'utf8');
    } catch (err) {
      finish(err instanceof Error ? err.message : String(err));
    }
  });
}

export function shouldUseDirectCoordinateClickForPlatformForTest(
  parsed: CoordinateClickParams,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === 'darwin') return !parsed.smooth;
  return platform === 'win32' || platform === 'linux';
}

const MACOS_TRUSTED_HELPER_CLEANUP_REGISTERED = { done: false };
let macosTrustedHelperState: { dir: string; bin: string; uid: number; allowAqua: boolean } | null = null;
let macosDirectInputCompilePromise: Promise<string> | null = null;

export function verifyTrustedMacosInputBinaryForTest(
  dirPath: string,
  binPath: string,
  expectedUid: number,
  allowWorldReadExecForAqua = false,
): boolean {
  try {
    const dirSt = lstatSync(dirPath);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return false;
    if (dirSt.uid !== expectedUid) return false;
    if ((dirSt.mode & 0o022) !== 0) return false;
    if (!allowWorldReadExecForAqua && (dirSt.mode & 0o077) !== 0) return false;

    const binSt = lstatSync(binPath);
    if (binSt.isSymbolicLink() || !binSt.isFile()) return false;
    if (binSt.uid !== expectedUid) return false;
    if ((binSt.mode & 0o022) !== 0) return false;
    if (!allowWorldReadExecForAqua && (binSt.mode & 0o077) !== 0) return false;
    if ((binSt.mode & 0o100) === 0) return false;
    return true;
  } catch {
    return false;
  }
}

const MACOS_DIRECT_INPUT_OBJC_SOURCE = String.raw`
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <CoreFoundation/CoreFoundation.h>
#import <CoreGraphics/CoreGraphics.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

static uint64_t monotonicMsNow(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (uint64_t)ts.tv_sec * 1000ULL + (uint64_t)(ts.tv_nsec / 1000000ULL);
}

static int deadlineExceeded(uint64_t deadlineMs) {
  return deadlineMs > 0 && monotonicMsNow() >= deadlineMs;
}

static int postKeycode(CGEventSourceRef src, CGKeyCode kc) {
  CGEventRef down = CGEventCreateKeyboardEvent(src, kc, true);
  CGEventRef up = CGEventCreateKeyboardEvent(src, kc, false);
  if (!down || !up) {
    if (down) CFRelease(down);
    if (up) CFRelease(up);
    return 0;
  }
  CGEventSetFlags(down, 0);
  CGEventSetFlags(up, 0);
  CGEventPost(kCGHIDEventTap, down);
  CGEventPost(kCGHIDEventTap, up);
  CFRelease(down);
  CFRelease(up);
  return 1;
}

static int postUnicode(CGEventSourceRef src, const UniChar *units, UniCharCount len) {
  CGEventRef down = CGEventCreateKeyboardEvent(src, 0, true);
  CGEventRef up = CGEventCreateKeyboardEvent(src, 0, false);
  if (!down || !up) {
    if (down) CFRelease(down);
    if (up) CFRelease(up);
    return 0;
  }
  CGEventKeyboardSetUnicodeString(down, len, units);
  CGEventKeyboardSetUnicodeString(up, len, units);
  CGEventSetFlags(down, 0);
  CGEventSetFlags(up, 0);
  CGEventPost(kCGHIDEventTap, down);
  CGEventPost(kCGHIDEventTap, up);
  CFRelease(down);
  CFRelease(up);
  return 1;
}

static int appMatchesOwner(NSString *owner, NSString *target) {
  if (!owner.length || !target.length) return 0;
  if ([owner compare:target options:NSCaseInsensitiveSearch] == NSOrderedSame) return 1;
  if ([target.lowercaseString hasSuffix:@".app"] && target.length > 4) {
    NSString *trimmed = [target substringToIndex:target.length - 4];
    if ([owner compare:trimmed options:NSCaseInsensitiveSearch] == NSOrderedSame) return 1;
  }
  return 0;
}

static int handleClickCommand(CGEventSourceRef src, const char *line, uint64_t deadlineMs, int *dispatchedAny) {
  double relX = 0, relY = 0;
  int button = 0, clicks = 1;
  char b64[2048];
  memset(b64, 0, sizeof(b64));
  if (sscanf(line + 2, "%lf %lf %d %d %2047s", &relX, &relY, &button, &clicks, b64) < 5) {
    fprintf(stderr, "macos_cgevent_bad_click_line\n");
    return 4;
  }
  if (deadlineExceeded(deadlineMs)) {
    fprintf(stderr, "deadline_exceeded\n");
    return *dispatchedAny ? 5 : 6;
  }
  if (clicks < 1) clicks = 1;
  if (clicks > 3) clicks = 3;
  NSString *b64Str = [NSString stringWithUTF8String:b64];
  NSData *appData = [[NSData alloc] initWithBase64EncodedString:b64Str options:0];
  NSString *appName = appData ? [[NSString alloc] initWithData:appData encoding:NSUTF8StringEncoding] : nil;
  appName = [appName stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
  if (!appName.length) {
    fprintf(stderr, "window_not_found\n");
    return 4;
  }
  pid_t bundlePid = 0;
  if ([appName containsString:@"."]) {
    NSArray<NSRunningApplication *> *apps = [NSRunningApplication runningApplicationsWithBundleIdentifier:appName];
    if (apps.count > 0) bundlePid = apps.firstObject.processIdentifier;
  }
  CFArrayRef list = CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID);
  if (!list) {
    fprintf(stderr, "macos_window_list_unavailable\n");
    return 4;
  }
  NSArray *arr = CFBridgingRelease(list);
  CGRect matchedBounds = CGRectZero;
  NSInteger matchedIdx = -1;
  NSInteger count = (NSInteger)arr.count;
  for (NSInteger idx = 0; idx < count; idx++) {
    NSDictionary *entry = arr[idx];
    NSNumber *layerNum = entry[(id)kCGWindowLayer];
    if (!layerNum || layerNum.intValue != 0) continue;
    NSDictionary *boundsDict = entry[(id)kCGWindowBounds];
    CGRect bounds = CGRectZero;
    if (!boundsDict || !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)boundsDict, &bounds)) continue;
    if (bounds.size.width <= 0 || bounds.size.height <= 0) continue;
    NSString *owner = entry[(id)kCGWindowOwnerName];
    if (appMatchesOwner(owner, appName)) {
      matchedBounds = bounds;
      matchedIdx = idx;
      break;
    }
  }
  if (matchedIdx < 0 && bundlePid > 0) {
    for (NSInteger idx = 0; idx < count; idx++) {
      NSDictionary *entry = arr[idx];
      NSNumber *layerNum = entry[(id)kCGWindowLayer];
      if (!layerNum || layerNum.intValue != 0) continue;
      NSNumber *pidNum = entry[(id)kCGWindowOwnerPID];
      if (!pidNum || pidNum.intValue != bundlePid) continue;
      NSDictionary *boundsDict = entry[(id)kCGWindowBounds];
      CGRect bounds = CGRectZero;
      if (!boundsDict || !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)boundsDict, &bounds)) continue;
      if (bounds.size.width <= 0 || bounds.size.height <= 0) continue;
      matchedBounds = bounds;
      matchedIdx = idx;
      break;
    }
  }
  if (matchedIdx < 0) {
    fprintf(stderr, "window_not_found\n");
    return 4;
  }
  if (relX < 0 || relY < 0 || relX > matchedBounds.size.width || relY > matchedBounds.size.height) {
    fprintf(stderr, "coords_out_of_window\n");
    return 4;
  }
  CGPoint screenPt = CGPointMake(matchedBounds.origin.x + relX, matchedBounds.origin.y + relY);
  for (NSInteger idx = 0; idx < matchedIdx; idx++) {
    NSDictionary *front = arr[idx];
    NSNumber *layerNum = front[(id)kCGWindowLayer];
    if (!layerNum || layerNum.intValue < 0) continue;
    NSNumber *alphaNum = front[(id)kCGWindowAlpha];
    if (alphaNum && alphaNum.doubleValue <= 0.01) continue;
    NSDictionary *boundsDict = front[(id)kCGWindowBounds];
    CGRect fBounds = CGRectZero;
    if (!boundsDict || !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)boundsDict, &fBounds)) continue;
    if (fBounds.size.width <= 0 || fBounds.size.height <= 0) continue;
    if (CGRectContainsPoint(fBounds, screenPt)) {
      fprintf(stderr, "window_occluded\n");
      return 4;
    }
  }
  CGEventType downType = kCGEventLeftMouseDown, upType = kCGEventLeftMouseUp;
  CGMouseButton cgBtn = kCGMouseButtonLeft;
  if (button == 1) {
    downType = kCGEventRightMouseDown; upType = kCGEventRightMouseUp; cgBtn = kCGMouseButtonRight;
  } else if (button == 2) {
    downType = kCGEventOtherMouseDown; upType = kCGEventOtherMouseUp; cgBtn = kCGMouseButtonCenter;
  }
  for (int i = 1; i <= clicks; i++) {
    if (deadlineExceeded(deadlineMs)) {
      fprintf(stderr, "deadline_exceeded\n");
      return *dispatchedAny ? 5 : 6;
    }
    CGEventRef down = CGEventCreateMouseEvent(src, downType, screenPt, cgBtn);
    CGEventRef up = CGEventCreateMouseEvent(src, upType, screenPt, cgBtn);
    if (!down || !up) {
      if (down) CFRelease(down);
      if (up) CFRelease(up);
      return *dispatchedAny ? 5 : 3;
    }
    CGEventSetFlags(down, 0);
    CGEventSetFlags(up, 0);
    CGEventSetIntegerValueField(down, kCGMouseEventClickState, i);
    CGEventSetIntegerValueField(up, kCGMouseEventClickState, i);
    CGEventPost(kCGHIDEventTap, down);
    CGEventPost(kCGHIDEventTap, up);
    *dispatchedAny = 1;
    CFRelease(down);
    CFRelease(up);
  }
  return 0;
}

int main(void) {
  if (!CGPreflightPostEventAccess() || !AXIsProcessTrusted()) {
    fprintf(stderr, "macos_post_event_access_denied\n");
    return 2;
  }
  CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStatePrivate);
  char buf[2400];
  uint64_t deadlineMs = 0;
  int dispatchedAny = 0;
  while (fgets(buf, sizeof(buf), stdin) != NULL) {
    if (buf[0] == 'D' && buf[1] == ' ') {
      unsigned long long budgetMs = strtoull(buf + 2, NULL, 10);
      if (budgetMs > 0) deadlineMs = monotonicMsNow() + (uint64_t)budgetMs;
      continue;
    }
    if (deadlineExceeded(deadlineMs)) {
      if (src) CFRelease(src);
      fprintf(stderr, "deadline_exceeded\n");
      return dispatchedAny ? 5 : 6;
    }
    if (buf[0] == 'K' && buf[1] == ' ') {
      long kc = strtol(buf + 2, NULL, 10);
      if (!postKeycode(src, (CGKeyCode)kc)) {
        if (src) CFRelease(src);
        return dispatchedAny ? 5 : 3;
      }
      dispatchedAny = 1;
    } else if (buf[0] == 'U' && buf[1] == ' ') {
      UniChar units[20];
      UniCharCount count = 0;
      char *p = buf + 2;
      while (*p && *p != '\n' && count < 20) {
        char *next = NULL;
        unsigned long val = strtoul(p, &next, 16);
        if (next == p) break;
        units[count++] = (UniChar)(val & 0xFFFF);
        if (*next == ',') p = next + 1;
        else break;
      }
      if (count > 0) {
        if (!postUnicode(src, units, count)) {
          if (src) CFRelease(src);
          return dispatchedAny ? 5 : 3;
        }
        dispatchedAny = 1;
      }
    } else if (buf[0] == 'C' && buf[1] == ' ') {
      int rc = handleClickCommand(src, buf, deadlineMs, &dispatchedAny);
      if (rc != 0) {
        if (src) CFRelease(src);
        return rc;
      }
    }
  }
  if (src) CFRelease(src);
  return 0;
}
`;

async function ensureMacosDirectInputHelperBinary(deadlineMs: number, signal?: AbortSignal): Promise<string> {
  throwIfSignalAborted(signal);
  const currentUid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const allowAqua = currentUid === 0;
  if (macosTrustedHelperState && verifyTrustedMacosInputBinaryForTest(
    macosTrustedHelperState.dir,
    macosTrustedHelperState.bin,
    macosTrustedHelperState.uid,
    macosTrustedHelperState.allowAqua,
  )) {
    return macosTrustedHelperState.bin;
  }
  macosTrustedHelperState = null;
  const remCheck = deadlineMs - Date.now();
  if (remCheck <= 0) {
    throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true });
  }
  if (macosDirectInputCompilePromise) {
    return macosDirectInputCompilePromise;
  }
  macosDirectInputCompilePromise = (async () => {
    const privDir = mkdtempSync(join(tmpdir(), 'imcodes-macos-input-'));
    const dirMode = allowAqua ? 0o755 : 0o700;
    const binMode = allowAqua ? 0o755 : 0o700;
    chmodSync(privDir, dirMode);
    if (!MACOS_TRUSTED_HELPER_CLEANUP_REGISTERED.done) {
      MACOS_TRUSTED_HELPER_CLEANUP_REGISTERED.done = true;
      process.once('exit', () => {
        if (macosTrustedHelperState) {
          try { void rm(macosTrustedHelperState.dir, { recursive: true, force: true }); } catch {}
        }
      });
    }
    const helperBin = join(privDir, 'input-helper');
    const remCompile = deadlineMs - Date.now();
    if (remCompile <= 0) {
      await rm(privDir, { recursive: true, force: true }).catch(() => undefined);
      throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true });
    }
    const res = await execFileWithStdinBounded(
      '/usr/bin/clang',
      [
        '-x', 'objective-c',
        '-O2',
        '-fobjc-arc',
        '-',
        '-o', helperBin,
        '-framework', 'AppKit',
        '-framework', 'CoreGraphics',
        '-framework', 'CoreFoundation',
        '-framework', 'ApplicationServices',
      ],
      MACOS_DIRECT_INPUT_OBJC_SOURCE,
      Math.max(1, remCompile),
      process.env,
      signal,
    );
    if (res.error) {
      await rm(privDir, { recursive: true, force: true }).catch(() => undefined);
      const mapped = mapExecFailureToSafeDirectCode(res, 'macos_cgevent_compile_failed', signal);
      throw new DirectInputFailure(mapped.code, { aborted: mapped.aborted, timedOut: mapped.timedOut, partialOrUncertain: false });
    }
    await chmod(helperBin, binMode);
    if (!verifyTrustedMacosInputBinaryForTest(privDir, helperBin, currentUid, allowAqua)) {
      await rm(privDir, { recursive: true, force: true }).catch(() => undefined);
      throw new DirectInputFailure('macos_untrusted_helper_binary', { partialOrUncertain: false });
    }
    macosTrustedHelperState = { dir: privDir, bin: helperBin, uid: currentUid, allowAqua };
    return helperBin;
  })();
  try {
    return await macosDirectInputCompilePromise;
  } finally {
    macosDirectInputCompilePromise = null;
  }
}

async function runMacosDirectInputCommands(
  commandsText: string,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const helperBin = await ensureMacosDirectInputHelperBinary(deadlineMs, signal);
  throwIfSignalAborted(signal);
  const remExec = deadlineMs - Date.now();
  if (remExec <= 0) {
    throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true });
  }
  const currentUid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const isRoot = currentUid === 0;
  if (!macosTrustedHelperState || !verifyTrustedMacosInputBinaryForTest(
    macosTrustedHelperState.dir,
    helperBin,
    currentUid,
    isRoot,
  )) {
    throw new DirectInputFailure('macos_untrusted_helper_binary', { partialOrUncertain: false });
  }
  let file = helperBin;
  let argv: string[] = [];
  if (isRoot) {
    const aquaUser = await resolveMacosUserSession();
    throwIfSignalAborted(signal);
    const remPostAqua = deadlineMs - Date.now();
    if (remPostAqua <= 0) {
      throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true });
    }
    file = MACOS_LAUNCHCTL_PATH;
    argv = macosUserSessionLaunchctlArgs(aquaUser, { executable: helperBin });
  }
  const remFinal = Math.max(1, deadlineMs - Date.now());
  const payload = `D ${remFinal}\n${commandsText}`;
  const res = await execFileWithStdinBounded(file, argv, payload, remFinal, process.env, signal);
  if (res.error) {
    if (res.aborted || signal?.aborted) {
      throw new DirectInputFailure(
        res.stdinDispatched ? DIRECT_INPUT_PARTIAL_DELIVERY_ERROR : 'aborted',
        { partialOrUncertain: Boolean(res.stdinDispatched), aborted: true },
      );
    }
    if (res.timedOut) {
      throw new DirectInputFailure(
        res.stdinDispatched ? DIRECT_INPUT_PARTIAL_DELIVERY_ERROR : TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED,
        { partialOrUncertain: Boolean(res.stdinDispatched), timedOut: true },
      );
    }
    if (res.exitCode === 5) {
      throw new DirectInputFailure(DIRECT_INPUT_PARTIAL_DELIVERY_ERROR, { partialOrUncertain: true });
    }
    if (res.exitCode === 6) {
      throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { partialOrUncertain: false, timedOut: true });
    }
    throw new DirectInputFailure('macos_cgevent_not_dispatched', { partialOrUncertain: false });
  }
  return true;
}

export type LinuxKeyboardBackendSpec =
  | { kind: 'xdotool'; binary: string }
  | { kind: 'wtype'; binary: string }
  | { kind: 'ydotool'; binary: string };

export function linuxLocaleIsUtf8ForTest(val: string): boolean {
  const lower = val.trim().toLowerCase();
  return lower.includes('utf-8') || lower.includes('utf8');
}

export function resolveLinuxUtf8LocaleOverrideForTest(
  env: Record<string, string | undefined>,
  installedLocales: readonly string[],
): string | null {
  const effective = (env.LC_ALL?.trim() || env.LC_CTYPE?.trim() || env.LANG?.trim() || '');
  if (linuxLocaleIsUtf8ForTest(effective)) return null;
  const preferred = ['c.utf-8', 'c.utf8', 'en_us.utf-8', 'en_us.utf8', 'zh_cn.utf-8', 'zh_cn.utf8'];
  for (const target of preferred) {
    const found = installedLocales.find((loc) => loc.trim().toLowerCase() === target);
    if (found) return found.trim();
  }
  const anyUtf8 = installedLocales.find((loc) => linuxLocaleIsUtf8ForTest(loc));
  return anyUtf8 ? anyUtf8.trim() : null;
}

export type LinuxDesktopProtocol = 'wayland' | 'x11' | 'none';

export function resolveLinuxDesktopProtocolForTest(
  env: Record<string, string | undefined>,
): LinuxDesktopProtocol {
  const hasDisplay = Boolean(env.DISPLAY?.trim());
  const hasWayland = Boolean(env.WAYLAND_DISPLAY?.trim());
  const xdg = env.XDG_SESSION_TYPE?.trim().toLowerCase() ?? '';
  if (xdg === 'wayland') return 'wayland';
  if (hasWayland && xdg !== 'x11') return 'wayland';
  if (hasDisplay) return 'x11';
  if (hasWayland) return 'wayland';
  return 'none';
}

export function selectLinuxKeyboardBackendForTest(
  env: Record<string, string | undefined>,
  text: string,
  findBin: (name: string) => string | null,
): LinuxKeyboardBackendSpec {
  const protocol = resolveLinuxDesktopProtocolForTest(env);
  const hasWayland = Boolean(env.WAYLAND_DISPLAY?.trim());
  const nonAscii = hasNonAsciiChars(text);
  if (protocol === 'wayland') {
    if (hasWayland) {
      const wtype = findBin('wtype');
      if (wtype) return { kind: 'wtype', binary: wtype };
    }
    // Never fall back to X11/XWayland xdotool under Wayland: XTEST silently drops input
    // on native Wayland windows while exiting 0.
  } else if (protocol === 'x11') {
    const xdotool = findBin('xdotool');
    if (xdotool) return { kind: 'xdotool', binary: xdotool };
  }
  if (!nonAscii) {
    const ydotool = findBin('ydotool');
    if (ydotool) return { kind: 'ydotool', binary: ydotool };
    throw new DirectInputFailure('linux_keyboard_tool_unavailable', { partialOrUncertain: false });
  }
  throw new DirectInputFailure('linux_unicode_keyboard_unavailable', { partialOrUncertain: false });
}

export type XdotoolDelayTier = 0 | 30 | 50;

export function xdotoolDelayMsForTextForTest(text: string): XdotoolDelayTier {
  let delay: XdotoolDelayTier = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    if (cp > 0xffff) return 50;
    if (cp > 0x7f) delay = 30;
  }
  return delay;
}

export function splitXdotoolTextByDelayTierForTest(
  text: string,
): Array<{ text: string; delayMs: XdotoolDelayTier }> {
  if (!text) return [];
  const out: Array<{ text: string; delayMs: XdotoolDelayTier }> = [];
  let cur = '';
  let curDelay: XdotoolDelayTier | null = null;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    const tier: XdotoolDelayTier = cp > 0xffff ? 50 : cp > 0x7f ? 30 : 0;
    if (curDelay === null) {
      curDelay = tier;
      cur = ch;
    } else if (curDelay === tier) {
      cur += ch;
    } else {
      out.push({ text: cur, delayMs: curDelay });
      curDelay = tier;
      cur = ch;
    }
  }
  if (curDelay !== null && cur.length > 0) {
    out.push({ text: cur, delayMs: curDelay });
  }
  return out;
}

export function expandLinuxKeyboardSegmentsForTest(
  backend: LinuxKeyboardBackendSpec,
  segments: readonly KeyboardTextSegment[],
): KeyboardTextSegment[] {
  if (backend.kind !== 'xdotool') return [...segments];
  const out: KeyboardTextSegment[] = [];
  for (const seg of segments) {
    if (seg.kind !== 'text') {
      out.push(seg);
      continue;
    }
    for (const run of splitXdotoolTextByDelayTierForTest(seg.text)) {
      out.push({ kind: 'text', text: run.text });
    }
  }
  return out;
}

export function buildLinuxKeyboardCommandArgsForTest(
  backend: LinuxKeyboardBackendSpec,
  seg: KeyboardTextSegment,
): { binary: string; args: string[] } {
  if (backend.kind === 'xdotool') {
    if (seg.kind === 'tab') return { binary: backend.binary, args: ['key', '--clearmodifiers', 'Tab'] };
    if (seg.kind === 'return') return { binary: backend.binary, args: ['key', '--clearmodifiers', 'Return'] };
    const delay = xdotoolDelayMsForTextForTest(seg.text);
    return { binary: backend.binary, args: ['type', '--clearmodifiers', '--delay', String(delay), '--', seg.text] };
  }
  if (backend.kind === 'wtype') {
    if (seg.kind === 'tab') return { binary: backend.binary, args: ['-k', 'Tab'] };
    if (seg.kind === 'return') return { binary: backend.binary, args: ['-k', 'Return'] };
    return { binary: backend.binary, args: ['--', seg.text] };
  }
  if (seg.kind === 'tab') return { binary: backend.binary, args: ['key', '15:1', '15:0'] };
  if (seg.kind === 'return') return { binary: backend.binary, args: ['key', '28:1', '28:0'] };
  return { binary: backend.binary, args: ['type', '--key-delay', '0', '--', seg.text] };
}

export interface LinuxWindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function parseX11ClientListStackingForTest(text: string): number[] {
  const idx = text.indexOf('#');
  const raw = idx >= 0 ? text.slice(idx + 1) : text;
  const out: number[] = [];
  for (const token of raw.split(/[\s,]+/u)) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    const val = /^0x[0-9a-f]+$/iu.test(trimmed)
      ? Number.parseInt(trimmed.slice(2), 16)
      : (/^\d+$/u.test(trimmed) ? Number.parseInt(trimmed, 10) : Number.NaN);
    if (Number.isFinite(val) && val > 0) out.push(val);
  }
  return out;
}

export function checkX11WindowOcclusionForTest(
  stackingIdsBottomToTop: readonly number[],
  targetWinId: number,
  boundsByWinId: ReadonlyMap<number, LinuxWindowBounds>,
  screenX: number,
  screenY: number,
): 'ok' | 'window_occluded' | 'window_not_in_stacking' | 'occlusion_unverified' {
  const pos = stackingIdsBottomToTop.indexOf(targetWinId);
  if (pos < 0) return 'window_not_in_stacking';
  for (let i = pos + 1; i < stackingIdsBottomToTop.length; i += 1) {
    const aboveId = stackingIdsBottomToTop[i]!;
    const b = boundsByWinId.get(aboveId);
    if (!b || !Number.isFinite(b.width) || !Number.isFinite(b.height) || b.width <= 0 || b.height <= 0) {
      return 'occlusion_unverified';
    }
    if (screenX >= b.x && screenX <= b.x + b.width && screenY >= b.y && screenY <= b.y + b.height) {
      return 'window_occluded';
    }
  }
  return 'ok';
}

export function buildLinuxSmoothMouseMoveStepsForTest(
  startX: number,
  startY: number,
  targetX: number,
  targetY: number,
  steps = 8,
): Array<{ x: number; y: number }> {
  const count = Math.max(2, Math.min(20, Math.round(steps)));
  const out: Array<{ x: number; y: number }> = [];
  for (let i = 1; i <= count; i += 1) {
    const t = i / count;
    out.push({
      x: Math.round(startX + (targetX - startX) * t),
      y: Math.round(startY + (targetY - startY) * t),
    });
  }
  return out;
}

export function parseXdotoolMouseLocationShellForTest(text: string): { x: number; y: number } | null {
  let x: number | undefined;
  let y: number | undefined;
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('X=')) x = Number(trimmed.slice(2).trim());
    else if (trimmed.startsWith('Y=')) y = Number(trimmed.slice(2).trim());
  }
  if (x === undefined || !Number.isFinite(x) || y === undefined || !Number.isFinite(y)) return null;
  return { x, y };
}

export function parseXdotoolWindowGeometryShellForTest(text: string): LinuxWindowBounds | null {
  let x: number | undefined;
  let y: number | undefined;
  let width: number | undefined;
  let height: number | undefined;
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('X=')) x = Number(trimmed.slice(2).trim());
    else if (trimmed.startsWith('Y=')) y = Number(trimmed.slice(2).trim());
    else if (trimmed.startsWith('WIDTH=')) width = Number(trimmed.slice(6).trim());
    else if (trimmed.startsWith('HEIGHT=')) height = Number(trimmed.slice(7).trim());
  }
  if (
    x === undefined || !Number.isFinite(x)
    || y === undefined || !Number.isFinite(y)
    || width === undefined || !Number.isFinite(width) || width <= 0
    || height === undefined || !Number.isFinite(height) || height <= 0
  ) {
    return null;
  }
  return { x, y, width, height };
}

export function resolveWindowRelativeClickForTest(
  bounds: LinuxWindowBounds,
  relX: number,
  relY: number,
): { x: number; y: number } | null {
  if (!Number.isFinite(relX) || !Number.isFinite(relY)) return null;
  if (relX < 0 || relY < 0 || relX > bounds.width || relY > bounds.height) return null;
  return { x: Math.round(bounds.x + relX), y: Math.round(bounds.y + relY) };
}

export function buildLinuxXdotoolClickArgsForTest(
  absX: number,
  absY: number,
  button: CoordinateClickButton,
  clicks: 1 | 2 | 3,
): string[] {
  const btn = button === 'right' ? '3' : button === 'middle' ? '2' : '1';
  const args = ['mousemove', '--sync', String(absX), String(absY), 'click', '--clearmodifiers'];
  if (clicks > 1) {
    args.push('--repeat', String(clicks), '--delay', '0');
  }
  args.push(btn);
  return args;
}

function findExecutableInPathSync(pathVar: string | undefined, bin: string): string | null {
  const dirs = (pathVar || '/usr/local/bin:/usr/bin:/bin').split(':').filter(Boolean);
  for (const dir of dirs) {
    const candidate = join(dir, bin);
    try {
      const st = realpathSync(candidate);
      if (st) return candidate;
    } catch {
      // continue searching PATH
    }
  }
  return null;
}

type DirectKeyboardTestFn = (text: string) => Promise<boolean> | boolean;
type DirectClickTestFn = (params: CoordinateClickParams) => Promise<boolean> | boolean;

let directKeyboardTestHook: DirectKeyboardTestFn | null = null;
let directClickTestHook: DirectClickTestFn | null = null;
let directClickPlatformOverrideForTest: NodeJS.Platform | null = null;
let linuxExecRunnerOverrideForTest: ((file: string, args: string[], timeoutMs: number, env?: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<ExecOutcome>) | null = null;

export function setDirectKeyboardTypeTextForTest(fn: DirectKeyboardTestFn | null): void {
  if (!process.env.VITEST) throw new Error('test_only_hook');
  directKeyboardTestHook = fn;
}

export function setDirectCoordinateClickForTest(fn: DirectClickTestFn | null): void {
  if (!process.env.VITEST) throw new Error('test_only_hook');
  directClickTestHook = fn;
}

export function setDirectClickPlatformOverrideForTest(platform: NodeJS.Platform | null): void {
  if (!process.env.VITEST) throw new Error('test_only_hook');
  directClickPlatformOverrideForTest = platform;
}

export function setLinuxExecRunnerOverrideForTest(
  fn: ((file: string, args: string[], timeoutMs: number, env?: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<ExecOutcome>) | null,
): void {
  if (!process.env.VITEST) throw new Error('test_only_hook');
  linuxExecRunnerOverrideForTest = fn;
}

async function runDirectLinuxTypeText(
  text: string,
  deadlineMs: number,
  signal?: AbortSignal,
  deps?: { env?: NodeJS.ProcessEnv; findBin?: (name: string) => string | null },
): Promise<boolean> {
  const execFn = linuxExecRunnerOverrideForTest ?? execFileBounded;
  const env = deps?.env ?? resolveLinuxDesktopSessionEnv(process.env);
  const findBin = deps?.findBin ?? ((name: string) => findExecutableInPathSync(env.PATH, name));
  const backend = selectLinuxKeyboardBackendForTest(env, text, findBin);
  let childEnv: NodeJS.ProcessEnv = env;
  if (hasNonAsciiChars(text)) {
    const effective = (env.LC_ALL?.trim() || env.LC_CTYPE?.trim() || env.LANG?.trim() || '');
    if (!linuxLocaleIsUtf8ForTest(effective)) {
      throwIfSignalAborted(signal);
      const remLoc = deadlineMs - Date.now();
      if (remLoc <= 0) {
        throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true });
      }
      const localeBin = findBin('locale') ?? '/usr/bin/locale';
      const locRes = await execFn(localeBin, ['-a'], Math.min(remLoc, 1_500), env, signal);
      if (locRes.aborted || signal?.aborted) {
        throw new DirectInputFailure('aborted', { aborted: true });
      }
      if (locRes.timedOut || deadlineMs - Date.now() <= 0) {
        throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true });
      }
      const installed = locRes.error ? [] : locRes.stdout.split(/\r?\n/u).map((s) => s.trim()).filter(Boolean);
      const utf8Loc = resolveLinuxUtf8LocaleOverrideForTest(env, installed);
      if (!utf8Loc) throw new DirectInputFailure('linux_non_utf8_locale_fallback', { partialOrUncertain: false });
      childEnv = { ...env, LC_ALL: utf8Loc, LC_CTYPE: utf8Loc };
    }
  }
  let dispatchedAny = false;
  for (const seg of expandLinuxKeyboardSegmentsForTest(backend, tokenizeKeyboardTextSegments(text))) {
    if (signal?.aborted) {
      throw new DirectInputFailure(
        dispatchedAny ? DIRECT_INPUT_PARTIAL_DELIVERY_ERROR : 'aborted',
        { partialOrUncertain: dispatchedAny, aborted: true },
      );
    }
    const rem = deadlineMs - Date.now();
    if (rem <= 0) {
      throw new DirectInputFailure(
        dispatchedAny ? DIRECT_INPUT_PARTIAL_DELIVERY_ERROR : TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED,
        { partialOrUncertain: dispatchedAny, timedOut: true },
      );
    }
    const { binary, args } = buildLinuxKeyboardCommandArgsForTest(backend, seg);
    const res = await execFn(binary, args, rem, childEnv, signal);
    if (res.error) {
      const mapped = mapExecFailureToSafeDirectCode(res, 'linux_keyboard_exec_failed', signal);
      const partial = dispatchedAny || mapped.aborted || mapped.timedOut;
      if (mapped.aborted) {
        throw new DirectInputFailure(partial ? DIRECT_INPUT_PARTIAL_DELIVERY_ERROR : 'aborted', { partialOrUncertain: partial, aborted: true });
      }
      if (mapped.timedOut) {
        throw new DirectInputFailure(partial ? DIRECT_INPUT_PARTIAL_DELIVERY_ERROR : TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { partialOrUncertain: partial, timedOut: true });
      }
      if (dispatchedAny) {
        throw new DirectInputFailure(DIRECT_INPUT_PARTIAL_DELIVERY_ERROR, { partialOrUncertain: true });
      }
      throw new DirectInputFailure(mapped.code, { partialOrUncertain: false });
    }
    dispatchedAny = true;
  }
  return true;
}

export async function runDirectLinuxTypeTextForTest(
  text: string,
  deadlineMs: number,
  signal: AbortSignal | undefined,
  deps: { env?: NodeJS.ProcessEnv; findBin?: (name: string) => string | null },
): Promise<boolean> {
  return runDirectLinuxTypeText(text, deadlineMs, signal, deps);
}

async function runDirectLinuxClick(
  params: CoordinateClickParams,
  deadlineMs: number,
  signal?: AbortSignal,
  deps?: { env?: NodeJS.ProcessEnv; findBin?: (name: string) => string | null },
): Promise<boolean> {
  const execFn = linuxExecRunnerOverrideForTest ?? execFileBounded;
  const env = deps?.env ?? resolveLinuxDesktopSessionEnv(process.env);
  if (resolveLinuxDesktopProtocolForTest(env) !== 'x11' || !env.DISPLAY?.trim()) {
    throw new DirectInputFailure('linux_x11_display_required');
  }
  const findBin = deps?.findBin ?? ((name: string) => findExecutableInPathSync(env.PATH, name));
  const xdotool = findBin('xdotool');
  if (!xdotool) throw new DirectInputFailure('linux_xdotool_unavailable');
  const escaped = params.app.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const pattern = `^${escaped}$`;
  let winId: string | null = null;
  for (const flag of ['--classname', '--class', '--name']) {
    throwIfSignalAborted(signal);
    const rem = deadlineMs - Date.now();
    if (rem <= 0) throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true });
    const searchRes = await execFn(xdotool, ['search', '--onlyvisible', flag, '--', pattern], rem, env, signal);
    if (!searchRes.error) {
      const ids = searchRes.stdout.split(/\r?\n/u).map((l) => l.trim()).filter((l) => /^\d+$/u.test(l));
      if (ids.length === 1) {
        winId = ids[0]!;
        break;
      }
    } else if (searchRes.aborted || signal?.aborted) {
      throw new DirectInputFailure('aborted', { aborted: true });
    } else if (searchRes.timedOut) {
      throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true });
    }
  }
  if (!winId) throw new DirectInputFailure('linux_window_origin_unavailable');
  const geomRem = deadlineMs - Date.now();
  if (geomRem <= 0) throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true });
  const geomRes = await execFn(xdotool, ['getwindowgeometry', '--shell', winId], geomRem, env, signal);
  if (geomRes.error) {
    const mapped = mapExecFailureToSafeDirectCode(geomRes, 'linux_window_geometry_failed', signal);
    throw new DirectInputFailure(mapped.code, { aborted: mapped.aborted, timedOut: mapped.timedOut });
  }
  const bounds = parseXdotoolWindowGeometryShellForTest(geomRes.stdout);
  if (!bounds) throw new DirectInputFailure('linux_window_geometry_unparseable');
  const pt = resolveWindowRelativeClickForTest(bounds, params.x, params.y);
  if (!pt) throw new DirectInputFailure('coords_out_of_window');

  // Verify X11 Z-order / occlusion BEFORE moving or clicking.
  const targetNum = Number.parseInt(winId, 10);
  const xprop = findBin('xprop');
  let occlusionVerified = false;
  if (xprop && Number.isFinite(targetNum)) {
    const stackRem = deadlineMs - Date.now();
    if (stackRem <= 0) throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true });
    const stackRes = await execFn(xprop, ['-root', '_NET_CLIENT_LIST_STACKING'], stackRem, env, signal);
    if (stackRes.aborted || signal?.aborted) throw new DirectInputFailure('aborted', { aborted: true });
    if (stackRes.timedOut) throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true });
    if (!stackRes.error) {
      const stacking = parseX11ClientListStackingForTest(stackRes.stdout);
      const targetPos = stacking.indexOf(targetNum);
      if (targetPos >= 0) {
        const boundsById = new Map<number, LinuxWindowBounds>();
        boundsById.set(targetNum, bounds);
        for (let i = targetPos + 1; i < stacking.length; i += 1) {
          const aboveId = stacking[i]!;
          const abRem = deadlineMs - Date.now();
          if (abRem <= 0) throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true });
          const abRes = await execFn(xdotool, ['getwindowgeometry', '--shell', String(aboveId)], abRem, env, signal);
          if (abRes.aborted || signal?.aborted) throw new DirectInputFailure('aborted', { aborted: true });
          if (abRes.timedOut) throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true });
          if (!abRes.error) {
            const abBounds = parseXdotoolWindowGeometryShellForTest(abRes.stdout);
            if (abBounds) boundsById.set(aboveId, abBounds);
          }
        }
        const check = checkX11WindowOcclusionForTest(stacking, targetNum, boundsById, pt.x, pt.y);
        if (check === 'window_occluded') throw new DirectInputFailure('window_occluded');
        if (check === 'occlusion_unverified') throw new DirectInputFailure('linux_occlusion_unverified');
        if (check === 'ok') occlusionVerified = true;
      }
    }
  }
  if (!occlusionVerified) {
    const activeRem = deadlineMs - Date.now();
    if (activeRem <= 0) throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true });
    const activeRes = await execFn(xdotool, ['getactivewindow'], activeRem, env, signal);
    if (activeRes.aborted || signal?.aborted) throw new DirectInputFailure('aborted', { aborted: true });
    if (activeRes.timedOut) throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true });
    if (activeRes.error || activeRes.stdout.trim() !== winId) {
      throw new DirectInputFailure('linux_occlusion_unverified');
    }
  }

  if (params.smooth) {
    const locRem = deadlineMs - Date.now();
    if (locRem <= 0) throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true });
    const locRes = await execFn(xdotool, ['getmouselocation', '--shell'], locRem, env, signal);
    if (locRes.aborted || signal?.aborted) throw new DirectInputFailure('aborted', { aborted: true });
    if (locRes.timedOut) throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true });
    const cur = !locRes.error ? parseXdotoolMouseLocationShellForTest(locRes.stdout) : null;
    if (cur) {
      const steps = buildLinuxSmoothMouseMoveStepsForTest(cur.x, cur.y, pt.x, pt.y, 8);
      for (const stepPt of steps) {
        throwIfSignalAborted(signal);
        const stepRem = deadlineMs - Date.now();
        if (stepRem <= 0) throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true });
        const mvRes = await execFn(xdotool, ['mousemove', '--sync', String(stepPt.x), String(stepPt.y)], stepRem, env, signal);
        if (mvRes.error) {
          const mapped = mapExecFailureToSafeDirectCode(mvRes, 'linux_xdotool_move_failed', signal);
          throw new DirectInputFailure(mapped.code, { aborted: mapped.aborted, timedOut: mapped.timedOut });
        }
        await sleepCancellable(15, signal);
      }
    }
  }

  const clickRem = deadlineMs - Date.now();
  if (clickRem <= 0) throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true });
  const clickArgs = buildLinuxXdotoolClickArgsForTest(pt.x, pt.y, params.button, params.clicks);
  const clickRes = await execFn(xdotool, clickArgs, clickRem, env, signal);
  if (clickRes.error) {
    const mapped = mapExecFailureToSafeDirectCode(clickRes, 'linux_xdotool_click_failed', signal);
    const spawned = !clickRes.errnoCode;
    const partial = params.clicks > 1 && (mapped.aborted || mapped.timedOut || spawned);
    throw new DirectInputFailure(
      partial ? DIRECT_INPUT_PARTIAL_DELIVERY_ERROR : mapped.code,
      { partialOrUncertain: partial, aborted: mapped.aborted, timedOut: mapped.timedOut },
    );
  }
  return true;
}

export async function runDirectLinuxClickForTest(
  params: CoordinateClickParams,
  deadlineMs: number,
  signal?: AbortSignal,
  deps?: { env?: NodeJS.ProcessEnv; findBin?: (name: string) => string | null },
): Promise<boolean> {
  return runDirectLinuxClick(params, deadlineMs, signal, deps);
}

async function tryDirectKeyboardTypeText(
  args: Record<string, unknown>,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  throwIfSignalAborted(signal);
  if (deadlineMs - Date.now() <= 0) {
    throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true });
  }
  if (typeof args.text !== 'string') return false;
  if (args.text === '') return true;
  if (directKeyboardTestHook) {
    return await directKeyboardTestHook(args.text);
  }
  if (process.env.VITEST) return false;
  if (process.platform === 'darwin') {
    const lines: string[] = [];
    for (const seg of tokenizeKeyboardTextSegments(args.text)) {
      if (seg.kind === 'tab') lines.push('K 48');
      else if (seg.kind === 'return') lines.push('K 36');
      else {
        for (const chunk of chunkUtf16UnitsForMacos(seg.text, MACOS_CGEVENT_MAX_UNICODE_UNITS)) {
          lines.push(`U ${chunk.map((u) => u.toString(16)).join(',')}`);
        }
      }
    }
    if (lines.length === 0) return true;
    return await runMacosDirectInputCommands(`${lines.join('\n')}\n`, deadlineMs, signal);
  }
  if (process.platform === 'win32') {
    return await runFastWindowsCoordinatePointerAction('type_text', args, deadlineMs, signal, true);
  }
  if (process.platform === 'linux') {
    return await runDirectLinuxTypeText(args.text, deadlineMs, signal);
  }
  return false;
}

async function tryDirectCoordinateClick(
  args: Record<string, unknown>,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  throwIfSignalAborted(signal);
  if (deadlineMs - Date.now() <= 0) {
    throw new DirectInputFailure(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED, { timedOut: true });
  }
  const parsed = parseFastCoordinateClickArgs('click', args);
  if (!parsed) return false;
  const effectivePlatform = directClickPlatformOverrideForTest ?? process.platform;
  if (!shouldUseDirectCoordinateClickForPlatformForTest(parsed, effectivePlatform)) {
    return false;
  }
  if (directClickTestHook) {
    return await directClickTestHook(parsed);
  }
  if (process.env.VITEST) return false;
  if (process.platform === 'darwin') {
    const btnInt = parsed.button === 'right' ? 1 : parsed.button === 'middle' ? 2 : 0;
    const appB64 = Buffer.from(parsed.app, 'utf8').toString('base64');
    return await runMacosDirectInputCommands(`C ${parsed.x} ${parsed.y} ${btnInt} ${parsed.clicks} ${appB64}\n`, deadlineMs, signal);
  }
  if (process.platform === 'win32') {
    return await runFastWindowsCoordinatePointerAction('click', args, deadlineMs, signal, true);
  }
  if (process.platform === 'linux') {
    return await runDirectLinuxClick(parsed, deadlineMs, signal);
  }
  return false;
}


function compressImageBase64WithWindowsDrawing(
  data: string,
  options: ComputerUseReturnOptions,
  ctx?: { deadlineMs?: number; signal?: AbortSignal },
  spawnImpl: typeof spawn = spawn,
): Promise<{ data: string; mimeType: string; truncated: boolean }> {
  const stepTimeout = remainingStepTimeoutMs(ctx?.deadlineMs, ctx?.signal);
  if (stepTimeout <= 0) {
    return Promise.resolve({ data: '', mimeType: 'image/jpeg', truncated: true });
  }
  const requestedWebp = options.imageFormat === 'webp';
  const targetFmt = options.imageFormat === 'png' ? 'png' : 'jpeg';
  const payload = JSON.stringify({
    data,
    format: targetFmt,
    quality: options.imageQuality,
    maxWidth: options.imageMaxWidth,
    maxB64Bytes: COMPUTER_USE_MAX_IMAGE_BASE64_BYTES,
  });
  const script = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json
$bytes = [Convert]::FromBase64String([string]$payload.data)
$srcStream = [System.IO.MemoryStream]::new($bytes)
$src = [System.Drawing.Image]::FromStream($srcStream)
$encodeAttempt = {
  param([string]$fmt, [int64]$q, [int]$mw)
  $scale = [Math]::Min(1.0, [double]$mw / [double]$src.Width)
  $w = [Math]::Max(1, [int][Math]::Round($src.Width * $scale))
  $h = [Math]::Max(1, [int][Math]::Round($src.Height * $scale))
  $bmp = [System.Drawing.Bitmap]::new($w, $h)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
  $g.DrawImage($src, 0, 0, $w, $h)
  $out = [System.IO.MemoryStream]::new()
  if ($fmt -eq 'png') {
    $m = 'image/png'
    $bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
  } else {
    $m = 'image/jpeg'
    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
    $encParams = [System.Drawing.Imaging.EncoderParameters]::new(1)
    $encParams.Param[0] = [System.Drawing.Imaging.EncoderParameter]::new([System.Drawing.Imaging.Encoder]::Quality, $q)
    $bmp.Save($out, $codec, $encParams)
  }
  $g.Dispose(); $bmp.Dispose()
  $b64 = [Convert]::ToBase64String($out.ToArray())
  $out.Dispose()
  return @{ data = $b64; mimeType = $m }
}
try {
  $attempts = if ([string]$payload.format -eq 'png') {
    @(
      @{ fmt = 'png'; q = [int64]$payload.quality; mw = [int]$payload.maxWidth },
      @{ fmt = 'jpeg'; q = [int64]45; mw = [Math]::Min([int]$payload.maxWidth, 1280) }
    )
  } else {
    @(
      @{ fmt = 'jpeg'; q = [int64]$payload.quality; mw = [int]$payload.maxWidth },
      @{ fmt = 'jpeg'; q = [Math]::Min([int64]$payload.quality, 40); mw = [Math]::Min([int]$payload.maxWidth, 960) }
    )
  }
  $usedFallback = $false
  foreach ($a in $attempts) {
    $res = & $encodeAttempt $a.fmt $a.q $a.mw
    if ($res.data.Length -le [int]$payload.maxB64Bytes) {
      [pscustomobject]@{ data = $res.data; mimeType = $res.mimeType; usedFallback = $usedFallback } | ConvertTo-Json -Compress
      exit 0
    }
    $usedFallback = $true
  }
  [pscustomobject]@{ data = ''; mimeType = 'image/jpeg'; usedFallback = $true } | ConvertTo-Json -Compress
} finally {
  $src.Dispose(); $srcStream.Dispose()
}
`;
  return new Promise((resolve, reject) => {
    const child = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let settled = false;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    const maxStdout = COMPUTER_USE_MAX_IMAGE_BASE64_BYTES + 8192;
    const cleanupListeners = () => {
      clearTimeout(timer);
      if (ctx?.signal) ctx.signal.removeEventListener('abort', onAbort);
    };
    const finishResolve = (value: { data: string; mimeType: string; truncated: boolean }) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      resolve(value);
    };
    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      reject(err);
    };
    const onAbort = () => {
      try { child.kill?.(); } catch { /* ignore */ }
      finishReject(new Error('image_compress_aborted'));
    };
    if (ctx?.signal) {
      ctx.signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(() => {
      try { child.kill?.(); } catch { /* ignore */ }
      finishReject(new Error('image_compress_timeout'));
    }, stepTimeout);
    timer.unref?.();
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes <= maxStdout) stdoutChunks.push(Buffer.from(chunk));
    });
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(Buffer.from(chunk)));
    child.on('error', (error) => {
      finishReject(error instanceof Error ? error : new Error(String(error)));
    });
    child.on('close', (code) => {
      if (code !== 0) {
        finishReject(new Error(Buffer.concat(stderrChunks).toString('utf8') || `image_compress_exit_${code}`));
        return;
      }
      if (stdoutBytes > maxStdout) {
        finishResolve({ data: '', mimeType: 'image/jpeg', truncated: true });
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(stdoutChunks).toString('utf8')) as {
          data?: unknown;
          mimeType?: unknown;
          usedFallback?: unknown;
        };
        if (typeof parsed.data !== 'string' || typeof parsed.mimeType !== 'string') throw new Error('invalid_image_compress_output');
        if (utf8Bytes(parsed.data) > COMPUTER_USE_MAX_IMAGE_BASE64_BYTES) {
          finishResolve({ data: '', mimeType: parsed.mimeType, truncated: true });
          return;
        }
        finishResolve({
          data: parsed.data,
          mimeType: parsed.mimeType,
          truncated: parsed.data.length === 0 || Boolean(parsed.usedFallback) || requestedWebp,
        });
      } catch (error) {
        finishReject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    attachPipeStdinErrorHandler(child.stdin, (err) => {
      try { child.kill?.(); } catch { /* ignore */ }
      finishReject(err);
    });
    child.stdin.end(payload);
  });
}

export async function compressImageBase64WithWindowsDrawingForTest(
  data: string,
  args: Record<string, unknown> | null,
  ctx?: { deadlineMs?: number; signal?: AbortSignal; spawnImpl?: typeof spawn },
): Promise<{ data: string; mimeType: string; truncated: boolean }> {
  return compressImageBase64WithWindowsDrawing(
    data,
    parseReturnOptions('get_app_state', args),
    ctx,
    ctx?.spawnImpl ?? spawn,
  );
}

export function boundComputerUseStateTextForTest(
  text: string,
  args: Record<string, unknown>,
): { text: string; truncated: boolean; omittedNodes: number } {
  const maxNodes = boundedInteger(
    args.maxNodes,
    COMPUTER_USE_STATE_DEFAULT_MAX_NODES,
    COMPUTER_USE_STATE_MAX_NODES,
  );
  const lines = text.split(/\r?\n/u);
  const kept: string[] = [];
  let keptNodes = 0;
  let keptBytes = 0;
  let index = 0;
  for (; index < lines.length; index += 1) {
    const line = lines[index]!;
    const isNode = line.trim().length > 0;
    if (isNode && keptNodes >= maxNodes) break;
    const nextBytes = utf8Bytes(line) + (kept.length > 0 ? 1 : 0);
    // Leave enough room for the explicit truncation marker.
    if (keptBytes + nextBytes > COMPUTER_USE_STATE_MAX_TEXT_BYTES - 64) break;
    kept.push(line);
    keptBytes += nextBytes;
    if (isNode) keptNodes += 1;
  }
  const omittedNodes = lines.slice(index).filter((line) => line.trim().length > 0).length;
  if (index >= lines.length) return { text, truncated: false, omittedNodes: 0 };
  const bounded = kept.join('\n');
  const marker = `truncated: ${Math.max(omittedNodes, 1)} nodes omitted`;
  return {
    text: bounded ? `${bounded}\n${marker}` : marker,
    truncated: true,
    omittedNodes: Math.max(omittedNodes, 1),
  };
}

async function normalizeContent(
  raw: unknown,
  options: ComputerUseReturnOptions,
  stateArgs?: Record<string, unknown>,
  ctx?: { deadlineMs?: number; signal?: AbortSignal },
): Promise<{ content: ComputerUseContentItem[]; truncated: boolean }> {
  const contentRaw = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as { content?: unknown }).content
    : undefined;
  const items = Array.isArray(contentRaw) ? contentRaw : [];
  let truncated = false;
  const content: ComputerUseContentItem[] = [];
  const stateText = stateArgs
    ? items.flatMap((item) => item
      && typeof item === 'object'
      && !Array.isArray(item)
      && (item as Record<string, unknown>).type === 'text'
      && typeof (item as Record<string, unknown>).text === 'string'
      ? [(item as { text: string }).text]
      : []).join('\n')
    : null;
  let emittedStateText = false;
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (record.type === 'text' && typeof record.text === 'string') {
      if (!options.includeState) continue;
      if (stateArgs) {
        if (emittedStateText) continue;
        emittedStateText = true;
        const bounded = boundComputerUseStateTextForTest(stateText ?? '', stateArgs);
        truncated ||= bounded.truncated;
        content.push({ type: 'text', text: bounded.text });
      } else {
        const cut = truncateUtf8(record.text, COMPUTER_USE_MAX_TEXT_BYTES);
        truncated ||= cut.truncated;
        content.push({ type: 'text', text: cut.value });
      }
      continue;
    }
    if (record.type === 'image' && typeof record.data === 'string') {
      if (!options.includeImage) continue;
      throwIfSignalAborted(ctx?.signal);
      const image = await compressImageBase64(record.data, options, ctx);
      truncated ||= image.truncated;
      if (image.data) {
        content.push({ type: 'image', data: image.data, mimeType: image.mimeType });
      }
    }
  }
  return { content, truncated };
}

export async function normalizeOpenComputerUseParsedResult(
  tool: string,
  args: Record<string, unknown> | null,
  parsed: unknown,
  ctx?: { deadlineMs?: number; signal?: AbortSignal },
): Promise<{ content: ComputerUseContentItem[]; truncated: boolean; isError: boolean }> {
  const returnOptions = parseReturnOptions(tool, args);
  const isError = Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed) && (parsed as { isError?: unknown }).isError);
  const stateArgs = !isError && (
    (tool === 'get_app_state' || tool === COMPUTER_USE_ACCESSIBILITY_TREE_TOOL)
    || (isActionTool(tool) && returnOptions.includeState)
  )
    ? (args ?? {})
    : undefined;
  const { content, truncated } = await normalizeContent(
    parsed,
    { ...returnOptions, includeState: returnOptions.includeState || isError },
    stateArgs,
    ctx,
  );
  if (!isError && isActionTool(tool) && !returnOptions.includeState) {
    return { content: [{ type: 'text', text: `${tool} completed` }, ...content], truncated, isError };
  }
  return { content, truncated, isError };
}

function actionableComputerUseError(
  tool: string,
  message: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const text = message.trim() || 'computer use tool failed';
  if (!isBrowserUseTool(tool)
    && platform === 'linux'
    && /(?:spawn|exec)\s+open-computer-use\s+ENOENT|open_computer_use_mcp_(?:not_running|exited:.*ENOENT)/iu.test(text)) {
    return 'Desktop app control is unavailable because the Open Computer Use helper is not installed on this Linux host. Install or repair the packaged Open Computer Use helper; browser automation is separate and remains available through browser_* tools.';
  }
  if (isBrowserUseTool(tool) && text.includes('browser_executable_not_found')) {
    return 'No supported browser is installed on this machine. Install Google Chrome, Chromium, or Microsoft Edge, then retry the browser request.';
  }
  if (platform === 'linux' && (
    /Namespace Atspi not available|No module named ['"]pyatspi['"]/.test(text)
    || /Linux runtime requires an active desktop session/i.test(text)
  )) {
    return 'Desktop app control is unavailable because this Linux host is missing AT-SPI accessibility support or a graphical desktop session. Browser automation is separate: install Google Chrome, Chromium, or Microsoft Edge and use a browser_* tool.';
  }
  if (platform === 'darwin' && text.includes('signed_macos_open_computer_use_helper_unavailable')) {
    return 'Desktop app control is unavailable because the packaged signed Open Computer Use app is unavailable or failed verification. Reinstall or repair the signed IM.codes package; no PATH helper was executed.';
  }
  if (platform === 'darwin' && text.includes('signed_macos_open_computer_use_helper_authenticity_failed')) {
    return 'Desktop app control is unavailable because the packaged Open Computer Use app failed signature verification. Reinstall or repair the signed IM.codes package; no unverified helper was executed.';
  }
  if (platform === 'darwin' && tool === 'screenshot' && /unsupportedTool\s*\(\s*["']?screenshot["']?\s*\)|unknown[_ ]tool.*screenshot/i.test(text)) {
    return 'macos_screenshot_unsupported_by_helper: OpenComputerUse MCP on macOS does not provide a screenshot tool. Upgrade or route screenshot requests through the verified aiDesk.to edge helper (aidesk-agent --aidesk-cu-server).';
  }
  if (platform === 'darwin' && (tool === 'get_app_state' || tool === COMPUTER_USE_ACCESSIBILITY_TREE_TOOL)
    && (/cgWindowNotFound/i.test(text) || /Apple event error -10005/i.test(text))) {
    return `${text} (hint: on macOS this often indicates macos_target_app_ax_disabled — Accessibility is granted, but the target app itself returned kAXErrorAPIDisabled/-25211, commonly after an on-disk auto-update while running. Restart the target app, use browser_* CDP for Chrome/Edge, or use screenshot + coordinate actions.)`;
  }
  return text;
}

export function normalizeComputerUseErrorForTest(
  tool: string,
  message: string,
  platform: NodeJS.Platform = process.platform,
): { error: string; truncated: boolean } {
  return normalizeError(message, tool, platform);
}

function normalizeError(
  message: string,
  tool = '',
  platform: NodeJS.Platform = process.platform,
): { error: string; truncated: boolean } {
  const text = actionableComputerUseError(tool, message, platform);
  const cut = truncateUtf8(text, COMPUTER_USE_MAX_ERROR_BYTES);
  return { error: cut.value || 'computer use tool failed', truncated: cut.truncated };
}

function selectOpenComputerUseResult(raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw;
  const last = raw.at(-1);
  if (last && typeof last === 'object' && !Array.isArray(last) && 'result' in last) {
    return (last as { result?: unknown }).result;
  }
  return last;
}

function shellCommandForPlatform(shell: string | undefined, command: string): { file: string; args: string[] } {
  if (process.platform === 'win32') {
    if (shell === 'cmd') return { file: 'cmd.exe', args: ['/d', '/s', '/c', command] };
    return { file: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command] };
  }
  return { file: shell === 'bash' ? 'bash' : 'sh', args: ['-lc', command] };
}

function runSessionShell(args: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; truncated: boolean; error?: string }> {
  const command = typeof args.command === 'string' ? args.command : '';
  if (!command) return Promise.resolve({ exitCode: null, stdout: '', stderr: '', timedOut: false, truncated: false, error: 'command is required' });
  if (signal?.aborted) {
    return Promise.resolve({ exitCode: null, stdout: '', stderr: '', timedOut: false, truncated: false, error: 'aborted' });
  }
  const cwd = typeof args.cwd === 'string' && args.cwd ? args.cwd : undefined;
  const shell = typeof args.shell === 'string' ? args.shell : undefined;
  const spec = shellCommandForPlatform(shell, command);
  return new Promise((resolve) => {
    const child = spawn(spec.file, spec.args, { cwd, windowsHide: true });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      resolve({ exitCode: null, stdout: Buffer.concat(stdoutChunks).toString('utf8'), stderr: Buffer.concat(stderrChunks).toString('utf8'), timedOut: false, truncated, error: 'aborted' });
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      child.kill();
      resolve({ exitCode: null, stdout: Buffer.concat(stdoutChunks).toString('utf8'), stderr: Buffer.concat(stderrChunks).toString('utf8'), timedOut: true, truncated, error: 'shell_session1_timeout' });
    }, timeoutMs);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    const collect = (chunks: Buffer[], which: 'stdout' | 'stderr') => (chunk: Buffer) => {
      const max = SHELL_SESSION1_OUTPUT_MAX_BYTES;
      const current = which === 'stdout' ? stdoutBytes : stderrBytes;
      if (current >= max) { truncated = true; return; }
      const next = Buffer.from(chunk);
      const room = max - current;
      chunks.push(next.byteLength > room ? next.subarray(0, room) : next);
      if (which === 'stdout') stdoutBytes += Math.min(next.byteLength, room);
      else stderrBytes += Math.min(next.byteLength, room);
      if (next.byteLength > room) truncated = true;
    };
    child.stdout.on('data', collect(stdoutChunks, 'stdout'));
    child.stderr.on('data', collect(stderrChunks, 'stderr'));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ exitCode: null, stdout: Buffer.concat(stdoutChunks).toString('utf8'), stderr: Buffer.concat(stderrChunks).toString('utf8'), timedOut: false, truncated, error: err.message });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({
        exitCode: code,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut: false,
        truncated,
      });
    });
  });
}

async function runShellSession1(request: ComputerUseRequest, timeoutMs: number, started: number, signal?: AbortSignal): Promise<ComputerUseResult> {
  const result = await runSessionShell(request.arguments ?? {}, timeoutMs, signal);
  const payload = {
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    timedOut: result.timedOut,
    ...(result.error ? { error: result.error } : {}),
    truncated: result.truncated,
  };
  const ok = result.error === undefined && !result.timedOut;
  return {
    correlationId: request.correlationId,
    ok,
    tool: request.tool,
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    durationMs: Date.now() - started,
    ...(ok ? {} : { error: result.error ?? 'shell_session1_failed' }),
    ...(result.timedOut ? { timedOut: true } : {}),
    ...(result.truncated ? { truncated: true } : {}),
  };
}

const BROWSER_USE_TOOLS = new Set<string>([
  'browser_open',
  'browser_navigate',
  'browser_snapshot',
  'browser_click',
  'browser_fill',
  'browser_press',
  'browser_evaluate',
  'browser_batch',
  'browser_close',
]);

function isBrowserUseTool(tool: string): boolean {
  return BROWSER_USE_TOOLS.has(tool);
}

function optionalStringArg(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function truncateJsonText(value: unknown, maxBytes: number = COMPUTER_USE_MAX_TEXT_BYTES): { text: string; truncated: boolean } {
  let text: string;
  try { text = typeof value === 'string' ? value : JSON.stringify(value, null, 2); }
  catch { text = String(value); }
  const truncated = truncateUtf8(text, maxBytes);
  return { text: truncated.value, truncated: truncated.truncated };
}

interface CdpResponse { id?: number; result?: unknown; error?: { message?: string; data?: string } }
interface CdpEvent { method?: string; params?: unknown }

interface BrowserCdpExceptionDetails {
  text?: string;
  exception?: { className?: string; description?: string };
}

function browserCdpExceptionMessage(details: BrowserCdpExceptionDetails): string {
  const description = details.exception?.description?.trim();
  const marker = description?.match(/^(?:[A-Za-z]*Error:\s*)*(invalid_selector|element_not_found):\s*([^\r\n]*)/u);
  let message: string;
  if (marker) {
    message = `${marker[1]}: ${marker[2]}`.trimEnd();
  } else if (description
    && /SyntaxError/u.test(description)
    && /querySelector|invalid selector|valid selector/iu.test(description)) {
    message = `invalid_selector: ${description.split(/\r?\n/u, 1)[0]}`;
  } else {
    const reason = description
      || details.exception?.className?.trim()
      || details.text?.trim()
      || 'browser_evaluate_failed';
    message = `page_exception: ${reason}`;
  }
  return truncateUtf8(message, COMPUTER_USE_MAX_ERROR_BYTES).value;
}

export function browserCdpExceptionMessageForTest(details: BrowserCdpExceptionDetails): string {
  return browserCdpExceptionMessage(details);
}

type BrowserSelectorAction = 'click' | 'fill' | 'focus';

function browserWaitCheckScript(args: Record<string, unknown>): string {
  const selector = optionalStringArg(args, 'selector');
  const text = optionalStringArg(args, 'text');
  const exact = args.exact === true;
  return `(() => {
    const selector = ${JSON.stringify(selector ?? null)};
    const explicitText = ${JSON.stringify(text ?? null)};
    const exact = ${JSON.stringify(exact)};
    function visible(el) { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }
    function hasVisibleText(wanted) {
      if (!wanted) return false;
      const all = Array.from(document.querySelectorAll('a,button,input,textarea,select,[role="button"],[role="link"],label,[tabindex],span,div,p,h1,h2,h3,h4,li,td,th'));
      for (const candidate of all) {
        if (!visible(candidate)) continue;
        const t = (candidate.innerText || candidate.textContent || candidate.getAttribute('aria-label') || candidate.getAttribute('placeholder') || '').trim();
        if (exact ? t === wanted : t.includes(wanted)) return true;
      }
      return false;
    }
    if (selector) {
      if (selector.startsWith('text=')) {
        if (hasVisibleText(selector.slice('text='.length).trim())) return true;
      } else {
        let el = null;
        try { el = document.querySelector(selector); }
        catch (error) { throw new Error('invalid_selector: ' + (error instanceof Error ? error.message : String(error))); }
        if (el && visible(el)) return true;
      }
    }
    if (explicitText && hasVisibleText(explicitText)) return true;
    return false;
  })()`;
}

function browserSelectorScript(args: Record<string, unknown>, action: BrowserSelectorAction): string {
  const selector = optionalStringArg(args, 'selector');
  const text = optionalStringArg(args, 'text');
  const value = typeof args.value === 'string' ? args.value : '';
  const exact = args.exact === true;
  const selectorJson = JSON.stringify(selector ?? null);
  const textJson = JSON.stringify(text ?? null);
  const valueJson = JSON.stringify(value);
  return `(() => {
    const selector = ${selectorJson};
    const explicitText = ${textJson};
    const exact = ${JSON.stringify(exact)};
    const value = ${valueJson};
    function visible(el) { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }
    function byVisibleText(wanted) {
      if (!wanted) return null;
      const interactive = Array.from(document.querySelectorAll('a,button,input,textarea,select,[role="button"],[role="link"],label,[tabindex]'));
      const all = interactive.length > 0 ? interactive : Array.from(document.querySelectorAll('*'));
      const matches = all.map((candidate) => {
        const t = (candidate.innerText || candidate.textContent || candidate.getAttribute('aria-label') || candidate.getAttribute('placeholder') || '').trim();
        return { candidate, t };
      }).filter(({ candidate, t }) => visible(candidate) && (exact ? t === wanted : t.includes(wanted)));
      const exactMatch = matches.find(({ t }) => t === wanted);
      if (exactMatch) return exactMatch.candidate;
      matches.sort((left, right) => left.t.length - right.t.length);
      return matches[0]?.candidate || null;
    }
    let el = null;
    let selectorError = null;
    let selectorText = selector;
    if (selector) {
      if (selector.startsWith('text=')) {
        selectorText = selector.slice('text='.length).trim();
      } else {
        try { el = document.querySelector(selector); }
        catch (error) { selectorError = error instanceof Error ? error.message : String(error); }
      }
      if (!el) el = byVisibleText(selectorText);
    }
    if (!el) el = byVisibleText(explicitText);
    if (!el && selectorError) throw new Error('invalid_selector: ' + selectorError);
    if (!el) throw new Error('element_not_found: ' + (selector || explicitText || 'selector_or_text_required'));
    el.scrollIntoView({ block: 'center', inline: 'center' });
    el.focus?.();
    if (${JSON.stringify(action)} === 'click') { el.click(); return true; }
    if (${JSON.stringify(action)} === 'fill') {
      el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }
    return true;
  })()`;
}

export function browserSelectorScriptForTest(
  args: Record<string, unknown>,
  action: BrowserSelectorAction,
): string {
  return browserSelectorScript(args, action);
}

type CdpPending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

function isCdpAbortOrClosedError(err: unknown): boolean {
  return err instanceof Error && (err.message === 'aborted' || err.message === 'browser_cdp_closed');
}

class CdpClient {
  private ws: WebSocket | null = null;
  private connectingWs: WebSocket | null = null;
  private connectingAbort: ((error: Error) => void) | null = null;
  private closed = false;
  private nextId = 1;
  private pending = new Map<number, CdpPending>();
  private eventWaiters: Array<{
    method: string;
    settle: (outcome: { status: 'fired' } | { status: 'timeout' } | { status: 'closed'; error: Error }) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  constructor(private readonly endpoint: string) {}

  private terminateSocket(ws: WebSocket | null): void {
    if (!ws) return;
    // Absorb late handshake/socket errors triggered when tearing down an aborted connection.
    ws.on('error', () => {});
    try {
      if (ws.readyState === WebSocket.CONNECTING) {
        ws.terminate();
      } else if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CLOSING) {
        ws.close();
      }
    } catch {
      try { ws.terminate(); } catch {}
    }
  }

  async connect(timeoutMs: number): Promise<void> {
    if (this.closed) throw new Error('browser_cdp_closed');
    if (timeoutMs <= 0) throw new Error('browser_cdp_connect_timeout');
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.endpoint);
      this.connectingWs = ws;
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const detachPreOpen = () => {
        ws.off('open', onOpen);
        ws.off('error', onError);
        ws.off('close', onPreOpenClose);
      };

      const settleError = (error: Error) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        detachPreOpen();
        if (this.connectingWs === ws) this.connectingWs = null;
        if (this.connectingAbort === settleError) this.connectingAbort = null;
        this.terminateSocket(ws);
        reject(error);
      };

      const onOpen = () => {
        if (settled || this.closed) {
          settleError(new Error('browser_cdp_closed'));
          return;
        }
        settled = true;
        if (timer) clearTimeout(timer);
        detachPreOpen();
        if (this.connectingWs === ws) this.connectingWs = null;
        if (this.connectingAbort === settleError) this.connectingAbort = null;
        this.ws = ws;
        ws.on('message', (data) => this.onMessage(String(data)));
        ws.on('close', () => {
          if (this.ws === ws) this.ws = null;
          this.rejectAll(new Error('browser_cdp_closed'));
        });
        ws.on('error', (error) => {
          if (this.ws === ws) this.ws = null;
          this.rejectAll(error instanceof Error ? error : new Error(String(error)));
        });
        resolve();
      };

      const onError = (error: unknown) => {
        settleError(error instanceof Error ? error : new Error(String(error)));
      };

      const onPreOpenClose = () => {
        settleError(new Error('browser_cdp_closed'));
      };

      this.connectingAbort = settleError;
      timer = setTimeout(() => {
        settleError(new Error('browser_cdp_connect_timeout'));
      }, timeoutMs);
      timer.unref?.();

      ws.once('open', onOpen);
      ws.once('error', onError);
      ws.once('close', onPreOpenClose);

      if (this.closed) {
        settleError(new Error('browser_cdp_closed'));
      }
    });
  }

  call(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs: number = 30_000,
  ): Promise<unknown> {
    if (timeoutMs <= 0) return Promise.reject(new Error(`browser_cdp_timeout:${method}`));
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('browser_cdp_not_connected'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`browser_cdp_timeout:${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params }), (error) => {
        if (!error) return;
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  waitForEvent(
    method: string,
    timeoutMs: number,
  ): { promise: Promise<{ status: 'fired' } | { status: 'timeout' } | { status: 'closed'; error: Error }>; cancel: () => void } {
    let cancelFn: () => void = () => {};
    const promise = new Promise<{ status: 'fired' } | { status: 'timeout' } | { status: 'closed'; error: Error }>((resolve) => {
      let settled = false;
      const waiter = {
        method,
        settle: (outcome: { status: 'fired' } | { status: 'timeout' } | { status: 'closed'; error: Error }) => {
          if (settled) return;
          settled = true;
          clearTimeout(waiter.timer);
          resolve(outcome);
        },
        timer: setTimeout(() => {
          const idx = this.eventWaiters.indexOf(waiter);
          if (idx >= 0) this.eventWaiters.splice(idx, 1);
          waiter.settle({ status: 'timeout' });
        }, Math.max(1, timeoutMs)),
      };
      waiter.timer.unref?.();
      this.eventWaiters.push(waiter);
      cancelFn = () => {
        const idx = this.eventWaiters.indexOf(waiter);
        if (idx >= 0) this.eventWaiters.splice(idx, 1);
        waiter.settle({ status: 'timeout' });
      };
    });
    return { promise, cancel: cancelFn };
  }

  close(): void {
    this.closed = true;
    const connectingAbort = this.connectingAbort;
    this.connectingAbort = null;
    if (connectingAbort) connectingAbort(new Error('browser_cdp_closed'));
    const connectingWs = this.connectingWs;
    this.connectingWs = null;
    this.terminateSocket(connectingWs);
    const ws = this.ws;
    this.ws = null;
    this.terminateSocket(ws);
    this.rejectAll(new Error('browser_cdp_closed'));
  }

  private onMessage(raw: string): void {
    let message: CdpResponse & CdpEvent;
    try { message = JSON.parse(raw) as CdpResponse & CdpEvent; } catch { return; }
    if (typeof message.id === 'number') {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message || message.error.data || 'browser_cdp_error'));
      else pending.resolve(message.result);
      return;
    }
    if (message.method) {
      if (!(message as { sessionId?: unknown }).sessionId) {
        const waiters = this.eventWaiters.splice(0);
        for (const waiter of waiters) {
          if (waiter.method === message.method) waiter.settle({ status: 'fired' });
          else this.eventWaiters.push(waiter);
        }
      }
    }
  }

  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    for (const waiter of this.eventWaiters.splice(0)) {
      waiter.settle({ status: 'closed', error });
    }
  }
}

type BrowserPlatform = NodeJS.Platform;

export function browserExecutableCandidatesForTest(args: Record<string, unknown>, platform: BrowserPlatform): string[] {
  return browserExecutableCandidates(args, platform);
}

export function browserLaunchArgsForTest(userDataDir: string, args: Record<string, unknown>, platform: BrowserPlatform, env: NodeJS.ProcessEnv, debugPort = 0): string[] {
  return browserLaunchArgs(userDataDir, args, platform, env, debugPort);
}

export interface BrowserDiscoveryDeps {
  platform?: BrowserPlatform;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  homeDir?: string;
  uid?: number;
  extraCacheRoots?: string[];
  pathExists?: (path: string) => Promise<boolean>;
  whichCommand?: (command: string) => Promise<string | null>;
  isPrivateGroup?: (uid: number, gid: number) => Promise<boolean> | boolean;
}

export async function isSoleMemberPrivateGroupForTest(
  uid: number,
  gid: number,
  passwdText?: string,
  groupText?: string,
  nsswitchText?: string,
  systemdUserdbEntries?: string[] | null,
  systemdStaticUserdbEntries?: string[] | null,
): Promise<boolean> {
  if (typeof passwdText === 'string' && typeof groupText === 'string' && typeof nsswitchText === 'string') {
    return isSoleMemberPrivateGroupFromText(
      uid,
      gid,
      nsswitchText,
      systemdUserdbEntries ?? null,
      systemdStaticUserdbEntries ?? null,
      passwdText,
      groupText,
    );
  }
  return isSoleMemberPrivateGroupReal(uid, gid);
}

export async function firstExistingBrowserForTest(args: Record<string, unknown>, deps?: BrowserDiscoveryDeps): Promise<string> {
  return firstExistingBrowser(args, deps);
}

export async function isLinuxSnapBrowserWrapperForTest(candidate: string): Promise<boolean> {
  return isLinuxSnapBrowserWrapper(candidate);
}

function browserExecutableCandidates(
  args: Record<string, unknown>,
  platform: BrowserPlatform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const explicit = optionalStringArg(args, 'executablePath') ?? env.IMCODES_BROWSER_EXE?.trim();
  if (explicit) return [explicit];
  const channel = optionalStringArg(args, 'channel')?.toLowerCase();
  const wants = (name: 'chrome' | 'msedge' | 'chromium') => !channel
    || channel === name
    || (name === 'msedge' && channel === 'edge');
  if (platform === 'win32') return [
    ...(wants('msedge') ? [
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      ...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe')] : []),
    ] : []),
    ...(wants('chrome') ? [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      ...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe')] : []),
    ] : []),
  ];
  if (platform === 'darwin') return [
    ...(wants('chrome') ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'] : []),
    ...(wants('msedge') ? ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'] : []),
    ...(wants('chromium') ? ['/Applications/Chromium.app/Contents/MacOS/Chromium'] : []),
  ];
  return [
    ...(wants('chrome') ? ['google-chrome', 'google-chrome-stable', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'] : []),
    ...(wants('chromium') ? ['chromium-browser', 'chromium', '/usr/bin/chromium-browser', '/usr/bin/chromium'] : []),
    ...(wants('msedge') ? ['microsoft-edge', 'microsoft-edge-stable', '/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable'] : []),
  ];
}

async function isExecutableRegularFile(candidate: string): Promise<boolean> {
  try {
    const info = await stat(candidate);
    if (!info.isFile()) return false;
    await access(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const SNAP_WRAPPER_MARKERS = [
  '/snap/bin/',
  '/usr/bin/snap',
  'snap run',
  'snap install',
  'chromium snap',
  'firefox snap',
  'transitional package',
] as const;

const MAX_SNAP_SYMLINK_HOPS = 16;

function matchesSnapPath(candidatePath: string): boolean {
  return (
    candidatePath.startsWith('/snap/')
    || candidatePath.startsWith('/var/lib/snapd/snap/')
    || candidatePath === '/usr/bin/snap'
    || basename(candidatePath) === 'snap'
  );
}

function appendRelativePathPreservingSegments(baseDir: string, relPath: string): string {
  return `${baseDir === '/' ? '' : baseDir}/${relPath}`;
}

async function isLinuxSnapBrowserWrapper(candidate: string): Promise<boolean> {
  const normalized = candidate.trim();
  if (!normalized) return true;
  if (matchesSnapPath(normalized)) return true;

  // Keep `..` and alias directory segments intact until `realpath(dirname(current))`
  // lets the OS resolve intermediate directory symlinks before parent traversal.
  let current = isAbsolute(normalized)
    ? normalized
    : appendRelativePathPreservingSegments(await realpath('.').catch(() => resolve('.')), normalized);
  const visited = new Set<string>();
  for (let hop = 0; hop < MAX_SNAP_SYMLINK_HOPS; hop += 1) {
    if (matchesSnapPath(current)) return true;
    const parentDir = dirname(current);
    const realParent = await realpath(parentDir).catch(() => parentDir);
    const canonicalEntry = join(realParent, basename(current));
    if (matchesSnapPath(canonicalEntry)) return true;
    if (visited.has(canonicalEntry)) break;
    visited.add(canonicalEntry);

    let linkInfo;
    try {
      linkInfo = await lstat(canonicalEntry);
    } catch {
      break;
    }
    if (!linkInfo.isSymbolicLink()) break;
    let rawTarget: string;
    try {
      rawTarget = await readlink(canonicalEntry);
    } catch {
      break;
    }
    const next = isAbsolute(rawTarget)
      ? rawTarget
      : appendRelativePathPreservingSegments(realParent, rawTarget);
    if (matchesSnapPath(next)) return true;
    current = next;
  }

  const resolved = await realpath(normalized).catch(() => current);
  if (matchesSnapPath(resolved)) return true;

  try {
    const info = await stat(normalized);
    if (!info.isFile() || info.size > 32 * 1024) return false;
    const handle = await open(normalized, 'r');
    try {
      const buf = Buffer.alloc(Math.min(4096, info.size));
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
      if (bytesRead < 2 || buf[0] !== 0x23 || buf[1] !== 0x21) return false;
      const head = buf.subarray(0, bytesRead).toString('utf8').toLowerCase();
      return SNAP_WRAPPER_MARKERS.some((marker) => head.includes(marker));
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

async function isUsableLinuxAutoBrowser(candidate: string): Promise<boolean> {
  if (!await isExecutableRegularFile(candidate)) return false;
  if (await isLinuxSnapBrowserWrapper(candidate)) return false;
  return true;
}

type PrivateGroupChecker = (uid: number, gid: number) => Promise<boolean>;

interface PasswdEntry {
  name: string;
  uid: number;
  gid: number;
}

interface GroupEntry {
  name: string;
  gid: number;
  members: string[];
}

function parsePasswdEntries(text: string): PasswdEntry[] | null {
  const entries: PasswdEntry[] = [];
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('+') || line.startsWith('-')) return null;
    const parts = line.split(':');
    if (parts.length < 4 || !/^\d+$/u.test(parts[2]) || !/^\d+$/u.test(parts[3])) {
      return null;
    }
    entries.push({
      name: parts[0],
      uid: Number.parseInt(parts[2], 10),
      gid: Number.parseInt(parts[3], 10),
    });
  }
  return entries;
}

function parseGroupEntryLine(line: string): GroupEntry | null {
  if (line.startsWith('+') || line.startsWith('-')) return null;
  const parts = line.split(':');
  if (parts.length < 4 || !/^\d+$/u.test(parts[2])) return null;
  const members = parts[3]
    .split(',')
    .map((m) => m.trim())
    .filter((m) => m.length > 0);
  return {
    name: parts[0],
    gid: Number.parseInt(parts[2], 10),
    members,
  };
}

function parseGroupEntries(text: string): GroupEntry[] | null {
  const entries: GroupEntry[] = [];
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parsed = parseGroupEntryLine(line);
    if (!parsed) return null;
    entries.push(parsed);
  }
  return entries;
}

function parseNsswitchSources(value: string): string[] | null {
  let cleaned = '';
  let inBracket = false;
  for (const ch of value) {
    if (ch === '[') {
      if (inBracket) return null;
      inBracket = true;
      cleaned += ' ';
    } else if (ch === ']') {
      if (!inBracket) return null;
      inBracket = false;
      cleaned += ' ';
    } else if (!inBracket) {
      cleaned += ch;
    }
  }
  if (inBracket) return null;
  return cleaned.trim().split(/\s+/u).filter(Boolean);
}

function nsswitchProvesLocalPasswdGroupAuthoritative(
  nsswitchText: string,
  uid: number,
  systemdUserdbEntries: string[] | null,
  systemdStaticUserdbEntries: string[] | null,
): boolean {
  let passwdSources: string[] | null = null;
  let groupSources: string[] | null = null;
  let initgroupsSources: string[] | null = null;
  for (const rawLine of nsswitchText.split(/\r?\n/u)) {
    const line = rawLine.replace(/#.*$/u, '').trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const db = line.slice(0, colon).trim();
    const rest = line.slice(colon + 1);
    if (db === 'passwd') {
      if (passwdSources !== null) return false;
      passwdSources = parseNsswitchSources(rest);
      if (passwdSources === null) return false;
    } else if (db === 'group') {
      if (groupSources !== null) return false;
      groupSources = parseNsswitchSources(rest);
      if (groupSources === null) return false;
    } else if (db === 'initgroups') {
      if (initgroupsSources !== null) return false;
      initgroupsSources = parseNsswitchSources(rest);
      if (initgroupsSources === null) return false;
    }
  }
  if (!passwdSources || !groupSources) return false;
  if (passwdSources[0] !== 'files' || groupSources[0] !== 'files') return false;
  if (initgroupsSources !== null && initgroupsSources[0] !== 'files') return false;

  let usesSystemd = false;
  for (const src of [...passwdSources, ...groupSources, ...(initgroupsSources ?? [])]) {
    if (src === 'files') continue;
    if (src === 'systemd') {
      usesSystemd = true;
      continue;
    }
    return false;
  }
  if (usesSystemd) {
    if (uid >= 61_184 || !systemdUserdbEntries || !systemdStaticUserdbEntries) return false;
    if (systemdUserdbEntries.some((name) => name !== 'io.systemd.DynamicUser')) return false;
    if (systemdStaticUserdbEntries.length > 0) return false;
  }
  return true;
}

function isSoleMemberPrivateGroupFromText(
  uid: number,
  gid: number,
  nsswitchText: string,
  systemdUserdbEntries: string[] | null,
  systemdStaticUserdbEntries: string[] | null,
  passwdText: string,
  groupText: string,
): boolean {
  if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid <= 0 || uid !== gid) return false;
  if (!nsswitchProvesLocalPasswdGroupAuthoritative(nsswitchText, uid, systemdUserdbEntries, systemdStaticUserdbEntries)) {
    return false;
  }

  const passwdEntries = parsePasswdEntries(passwdText);
  if (!passwdEntries) return false;
  const matchingOwners = passwdEntries.filter((entry) => entry.uid === uid);
  if (matchingOwners.length !== 1) return false;
  const owner = matchingOwners[0];
  if (!owner.name || owner.gid !== gid) return false;
  if (passwdEntries.some((entry) => entry.uid !== uid && entry.gid === gid)) return false;

  const groupEntries = parseGroupEntries(groupText);
  if (!groupEntries) return false;
  const matchingGroups = groupEntries.filter((entry) => entry.gid === gid);
  if (matchingGroups.length !== 1) return false;
  const group = matchingGroups[0];
  return !group.members.some((member) => member !== owner.name);
}

const SYSTEMD_STATIC_USERDB_DIRS = [
  '/etc/userdb',
  '/run/userdb',
  '/run/host/userdb',
  '/usr/lib/userdb',
] as const;

async function readUserdbDirEntries(dirs: readonly string[]): Promise<string[] | null> {
  const entries: string[] = [];
  for (const dir of dirs) {
    try {
      const names = await readdir(dir);
      entries.push(...names);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') continue;
      return null;
    }
  }
  return entries;
}

async function isSoleMemberPrivateGroupReal(uid: number, gid: number): Promise<boolean> {
  if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid <= 0 || uid !== gid) return false;
  let nsswitchText: string;
  let passwdText: string;
  let groupText: string;
  let userdbEntries: string[] | null;
  let staticUserdbEntries: string[] | null;
  try {
    [nsswitchText, passwdText, groupText, userdbEntries, staticUserdbEntries] = await Promise.all([
      readFile('/etc/nsswitch.conf', 'utf8'),
      readFile('/etc/passwd', 'utf8'),
      readFile('/etc/group', 'utf8'),
      readUserdbDirEntries(['/run/systemd/userdb']),
      readUserdbDirEntries(SYSTEMD_STATIC_USERDB_DIRS),
    ]);
  } catch {
    return false;
  }
  return isSoleMemberPrivateGroupFromText(
    uid,
    gid,
    nsswitchText,
    userdbEntries,
    staticUserdbEntries,
    passwdText,
    groupText,
  );
}

function makePrivateGroupChecker(
  override?: (uid: number, gid: number) => Promise<boolean> | boolean,
): PrivateGroupChecker {
  const cache = new Map<string, boolean>();
  return async (uid: number, gid: number): Promise<boolean> => {
    const key = `${uid}:${gid}`;
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const value = override
      ? Boolean(await override(uid, gid))
      : await isSoleMemberPrivateGroupReal(uid, gid);
    cache.set(key, value);
    return value;
  };
}

async function isUnixTrustModeSafe(
  uid: number,
  gid: number,
  mode: number,
  allowRootStickyTemp: boolean,
  isPrivateGroup: PrivateGroupChecker,
): Promise<boolean> {
  if ((mode & 0o022) === 0) return true;
  if (allowRootStickyTemp && uid === 0 && (mode & 0o1000) !== 0) return true;
  if ((mode & 0o002) !== 0 || uid <= 0) return false;
  return await isPrivateGroup(uid, gid);
}

function isTrustedOwner(uid: number, trustedUid: number | undefined): boolean {
  if (typeof trustedUid !== 'number') return true;
  return trustedUid === 0 ? uid === 0 : (uid === trustedUid || uid === 0);
}

async function ancestorsAreSafe(
  startPath: string,
  trustedUid: number | undefined,
  strictFrom: boolean,
  isPrivateGroup: PrivateGroupChecker,
): Promise<boolean> {
  let current = startPath;
  while (true) {
    let st;
    try {
      st = await lstat(current);
    } catch {
      return false;
    }
    if (!isTrustedOwner(st.uid, trustedUid)) return false;
    if (!await isUnixTrustModeSafe(st.uid, st.gid, st.mode, !strictFrom, isPrivateGroup)) return false;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return true;
}

async function resolveTrustedPlaywrightExecutable(
  root: string,
  versionDirName: string,
  relExe: string,
  trustedUid: number | undefined,
  isPrivateGroup: PrivateGroupChecker,
): Promise<string | null> {
  const configuredRoot = resolve(root);
  const versionDir = join(configuredRoot, versionDirName);
  const subDir = join(versionDir, dirname(relExe));
  const exePath = join(versionDir, relExe);

  let rootLstat;
  try {
    rootLstat = await lstat(configuredRoot);
  } catch {
    return null;
  }
  if (!isTrustedOwner(rootLstat.uid, trustedUid)) return null;

  for (const dir of [versionDir, subDir]) {
    let st;
    try {
      st = await lstat(dir);
    } catch {
      return null;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
  }
  let exeLstat;
  try {
    exeLstat = await lstat(exePath);
  } catch {
    return null;
  }
  if (exeLstat.isSymbolicLink() || !exeLstat.isFile()) return null;

  let realRoot: string;
  let realExe: string;
  try {
    realRoot = await realpath(configuredRoot);
    realExe = await realpath(exePath);
  } catch {
    return null;
  }

  const relFromRoot = relative(realRoot, realExe);
  if (!relFromRoot || relFromRoot.startsWith('..') || isAbsolute(relFromRoot)) {
    return null;
  }

  // Ensure both the configured cache root path (before resolving root symlinks) and the resolved binary path stay inside trusted ownership/mode boundaries.
  if (!await ancestorsAreSafe(dirname(configuredRoot), trustedUid, false, isPrivateGroup)) return null;

  let cur = realExe;
  while (true) {
    let st;
    try {
      st = await lstat(cur);
    } catch {
      return null;
    }
    if (!isTrustedOwner(st.uid, trustedUid)) return null;
    if (!await isUnixTrustModeSafe(st.uid, st.gid, st.mode, false, isPrivateGroup)) return null;
    if (cur === realRoot) {
      const parentAboveRoot = dirname(cur);
      if (parentAboveRoot !== cur && !await ancestorsAreSafe(parentAboveRoot, trustedUid, false, isPrivateGroup)) {
        return null;
      }
      break;
    }
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }

  return (await isExecutableRegularFile(realExe)) ? realExe : null;
}

async function collectPlaywrightCacheRoots(deps: BrowserDiscoveryDeps): Promise<string[]> {
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  const homeDir = deps.homeDir ?? homedir();
  const extraCacheRoots = deps.extraCacheRoots ?? [];
  const roots: string[] = [];
  const seen = new Set<string>();
  const addRoot = (root: string | undefined, allowRelative = false) => {
    const trimmed = root?.trim();
    if (!trimmed) return;
    if (!isAbsolute(trimmed) && !allowRelative) return;
    const normalized = isAbsolute(trimmed) ? resolve(trimmed) : resolve(cwd, trimmed);
    if (seen.has(normalized)) return;
    seen.add(normalized);
    roots.push(normalized);
  };

  // Prefer current identity's own cache and explicitly configured admin/runtime caches only.
  const xdgCacheHome = env.XDG_CACHE_HOME?.trim();
  if (xdgCacheHome && isAbsolute(xdgCacheHome)) {
    addRoot(join(xdgCacheHome, 'ms-playwright'));
  }
  if (homeDir) {
    addRoot(join(homeDir, '.cache', 'ms-playwright'));
  }
  const envPath = env.PLAYWRIGHT_BROWSERS_PATH?.trim();
  if (envPath && envPath !== '0') {
    addRoot(envPath, true);
  }
  for (const root of extraCacheRoots) {
    addRoot(root);
  }
  return roots;
}

const PLAYWRIGHT_CHROMIUM_DIR_RE = /^chromium-(\d+)(?:$|[-_])/u;
const PLAYWRIGHT_CHROMIUM_RELATIVE_EXES = ['chrome-linux64/chrome', 'chrome-linux/chrome'] as const;

/** Find highest-revision trusted executable Chromium binary inside Linux Playwright caches. */
async function findPlaywrightChromiumExecutable(deps: BrowserDiscoveryDeps): Promise<string | null> {
  const trustedUid = deps.uid !== undefined ? deps.uid : process.getuid?.();
  const isPrivateGroup = makePrivateGroupChecker(deps.isPrivateGroup);
  const roots = await collectPlaywrightCacheRoots(deps);
  const candidates: Array<{ revision: number; rootOrder: number; relOrder: number; root: string; versionDirName: string; relExe: string }> = [];

  for (let rootOrder = 0; rootOrder < roots.length; rootOrder += 1) {
    const root = roots[rootOrder];
    let rootStat;
    try {
      rootStat = await stat(root);
    } catch {
      continue;
    }
    if (!rootStat.isDirectory()) continue;

    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const match = PLAYWRIGHT_CHROMIUM_DIR_RE.exec(entry.name);
      if (!match) continue;
      const revision = Number.parseInt(match[1], 10);
      if (!Number.isFinite(revision)) continue;
      for (let relOrder = 0; relOrder < PLAYWRIGHT_CHROMIUM_RELATIVE_EXES.length; relOrder += 1) {
        const relExe = PLAYWRIGHT_CHROMIUM_RELATIVE_EXES[relOrder];
        candidates.push({
          revision,
          rootOrder,
          relOrder,
          root,
          versionDirName: entry.name,
          relExe,
        });
      }
    }
  }

  candidates.sort((a, b) => (
    (b.revision - a.revision)
    || (a.rootOrder - b.rootOrder)
    || (a.relOrder - b.relOrder)
  ));

  for (const candidate of candidates) {
    const verifiedExe = await resolveTrustedPlaywrightExecutable(
      candidate.root,
      candidate.versionDirName,
      candidate.relExe,
      trustedUid,
      isPrivateGroup,
    );
    if (verifiedExe) {
      return verifiedExe;
    }
  }
  return null;
}

async function firstExistingBrowser(args: Record<string, unknown>, deps: BrowserDiscoveryDeps = {}): Promise<string> {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const pathExists = deps.pathExists ?? fileExists;
  const whichCommand = deps.whichCommand ?? (async (command: string) => {
    const proc = await execFileBounded(platform === 'win32' ? 'where' : 'which', [command], 2_000);
    const first = proc.stdout.split(/\r?\n/).find((line) => line.trim());
    return first ? first.trim() : null;
  });

  const explicit = optionalStringArg(args, 'executablePath') ?? env.IMCODES_BROWSER_EXE?.trim();
  const candidates = browserExecutableCandidates(args, platform, env);
  for (const candidate of candidates) {
    const hasPathSep = candidate.includes('/') || candidate.includes('\\');
    const resolved = hasPathSep
      ? (await pathExists(candidate) ? candidate : null)
      : await whichCommand(candidate);
    if (!resolved) continue;
    if (!explicit && platform === 'linux') {
      if (await isUsableLinuxAutoBrowser(resolved)) return resolved;
      continue;
    }
    return resolved;
  }

  const channel = optionalStringArg(args, 'channel')?.toLowerCase();
  if (!explicit && platform === 'linux' && (!channel || channel === 'chromium')) {
    const pwChromium = await findPlaywrightChromiumExecutable(deps);
    if (pwChromium) return pwChromium;
  }

  throw new Error('browser_executable_not_found');
}

/**
 * Reserve a concrete free loopback port for CDP.
 *
 * `--remote-debugging-port=0` makes Chrome pick a random port and report it
 * ONLY through `<user-data-dir>/DevToolsActivePort`. A CONFINED browser (snap,
 * flatpak, container) runs with a private /tmp mount namespace, so it writes
 * that file inside its own view (e.g.
 * `/tmp/snap-private-tmp/snap.chromium/tmp/<dir>/DevToolsActivePort`) while the
 * launcher polls the host path — which never appears. Startup then always failed
 * with `browser_debug_port_unavailable` even though the browser was healthy and
 * listening. Pinning a known port removes that file dependency entirely.
 */
async function reserveFreePort(): Promise<number> {
  return new Promise<number>((resolvePort, rejectPort) => {
    const server = createServer();
    server.once('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => (port ? resolvePort(port) : rejectPort(new Error('browser_debug_port_unavailable'))));
    });
  });
}

/**
 * Drop the `HeadlessChrome` token headless Chrome puts in its User-Agent. Search
 * engines and bot filters read it as an automation tell and serve a CAPTCHA
 * instead of content. Rewriting it to `Chrome` keeps the REAL version string, so
 * the UA stays accurate about the engine and never goes stale on browser upgrade.
 */
export function normalizeBrowserUserAgent(rawUserAgent: string): string {
  return rawUserAgent.replace(/HeadlessChrome\//g, 'Chrome/');
}

function browserLaunchArgs(
  userDataDir: string,
  args: Record<string, unknown>,
  platform: BrowserPlatform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  debugPort = 0,
): string[] {
  const headless = args.headless === true
    || (platform === 'linux' && args.headless !== false && !env.DISPLAY && !env.WAYLAND_DISPLAY);
  const explicitUserAgent = optionalStringArg(args, 'userAgent');
  const launchArgs = [
    `--remote-debugging-port=${debugPort}`,
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    // Drops the `navigator.webdriver` automation tell.
    '--disable-blink-features=AutomationControlled',
    // An explicit UA is known BEFORE launch, so pin it at the process level:
    // there it covers every target and every request from the first byte,
    // which a per-session CDP override cannot. Normalized either way so a
    // caller-supplied headless UA still cannot reintroduce the tell.
    ...(explicitUserAgent ? [`--user-agent=${normalizeBrowserUserAgent(explicitUserAgent)}`] : []),
  ];
  if (headless) launchArgs.splice(1, 0, '--headless=new');
  if (platform === 'linux') {
    launchArgs.splice(1, 0, '--disable-dev-shm-usage');
    if (args.noSandbox !== false) launchArgs.splice(1, 0, '--no-sandbox');
  }
  launchArgs.push('about:blank');
  return launchArgs;
}

interface BrowserCdpCaller {
  call(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
}

async function evaluateBrowserExpression(
  client: BrowserCdpCaller,
  expression: string,
  timeoutMs: number,
): Promise<unknown> {
  const boundedTimeout = Math.min(timeoutMs, 30_000);
  const result = await client.call('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    timeout: boundedTimeout,
  }, boundedTimeout) as {
    result?: { value?: unknown; description?: string };
    exceptionDetails?: BrowserCdpExceptionDetails;
  };
  if (result.exceptionDetails) throw new Error(browserCdpExceptionMessage(result.exceptionDetails));
  return result.result?.value ?? result.result?.description ?? null;
}

export async function evaluateBrowserExpressionForTest(
  client: BrowserCdpCaller,
  expression: string,
  timeoutMs = 30_000,
): Promise<unknown> {
  return evaluateBrowserExpression(client, expression, timeoutMs);
}

interface BrowserViewportScreenshot {
  item?: ComputerUseContentItem;
  truncated: boolean;
}

function browserImageFormat(args: Record<string, unknown>): 'jpeg' | 'png' | 'webp' {
  const value = args.imageFormat;
  return value === 'png' || value === 'webp' || value === 'jpeg' ? value : 'jpeg';
}

function browserImageQuality(args: Record<string, unknown>): number {
  const value = args.imageQuality;
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(Math.max(Math.round(value), 1), 100)
    : 60;
}

function browserImageMaxWidth(args: Record<string, unknown>): number {
  const value = args.imageMaxWidth;
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(Math.max(Math.round(value), 320), 3840)
    : 1280;
}

function remainingMsOrThrow(deadlineMs: number, timeoutError = 'browser_timeout'): number {
  const rem = deadlineMs - Date.now();
  if (rem <= 0) throw new Error(timeoutError);
  return rem;
}

async function captureBrowserViewport(
  client: BrowserCdpCaller,
  args: Record<string, unknown>,
  deadlineMsOrTimeout: number,
  options?: { isAbsoluteDeadline?: boolean; signal?: AbortSignal },
): Promise<BrowserViewportScreenshot> {
  if (args.includeImage !== true) return { truncated: false };
  throwIfSignalAborted(options?.signal);
  const maxCallMs = () => (
    options?.isAbsoluteDeadline
      ? Math.min(remainingMsOrThrow(deadlineMsOrTimeout), 30_000)
      : Math.min(deadlineMsOrTimeout, 30_000)
  );
  const metrics = await raceWithAbort(client.call('Page.getLayoutMetrics', {}, maxCallMs()), options?.signal).catch((err) => {
    if (options?.signal?.aborted || (err instanceof Error && err.message === 'aborted')) throw err;
    if (err instanceof Error && /timeout/i.test(err.message)) throw err;
    return null;
  }) as {
    cssVisualViewport?: { pageX?: unknown; pageY?: unknown; clientWidth?: unknown; clientHeight?: unknown };
  } | null;
  const viewport = metrics?.cssVisualViewport;
  const width = typeof viewport?.clientWidth === 'number' && viewport.clientWidth > 0 ? viewport.clientWidth : undefined;
  const height = typeof viewport?.clientHeight === 'number' && viewport.clientHeight > 0 ? viewport.clientHeight : undefined;
  const maxWidth = browserImageMaxWidth(args);
  const clip = width && height
    ? {
        x: typeof viewport?.pageX === 'number' ? viewport.pageX : 0,
        y: typeof viewport?.pageY === 'number' ? viewport.pageY : 0,
        width,
        height,
        scale: Math.min(1, maxWidth / width),
      }
    : undefined;

  const requestedFormat = browserImageFormat(args);
  const attempts: Array<{ format: 'jpeg' | 'png' | 'webp'; quality?: number }> = requestedFormat === 'png'
    ? [{ format: 'png' }, { format: 'jpeg', quality: 45 }]
    : [
        { format: requestedFormat, quality: browserImageQuality(args) },
        { format: requestedFormat, quality: 40 },
        { format: 'jpeg', quality: 25 },
      ];

  let usedFallback = false;
  for (const attempt of attempts) {
    throwIfSignalAborted(options?.signal);
    const raw = await raceWithAbort(client.call('Page.captureScreenshot', {
      format: attempt.format,
      ...(attempt.quality !== undefined ? { quality: attempt.quality } : {}),
      fromSurface: true,
      captureBeyondViewport: false,
      ...(clip ? { clip } : {}),
    }, maxCallMs()), options?.signal) as { data?: unknown };
    if (typeof raw?.data !== 'string' || raw.data.length === 0) throw new Error('browser_screenshot_missing_data');
    if (utf8Bytes(raw.data) <= COMPUTER_USE_MAX_IMAGE_BASE64_BYTES) {
      return {
        item: {
          type: 'image',
          data: raw.data,
          mimeType: `image/${attempt.format}`,
        },
        truncated: usedFallback,
      };
    }
    usedFallback = true;
  }
  return { truncated: true };
}

export async function captureBrowserViewportForTest(
  client: BrowserCdpCaller,
  args: Record<string, unknown>,
  timeoutMs = 30_000,
): Promise<BrowserViewportScreenshot> {
  return captureBrowserViewport(client, args, timeoutMs);
}

export interface BrowserAutomationEndpoint {
  cdpEndpoint: string;
  cdpHost: string;
  cdpPort: number;
}

interface BrowserAttachEndpoint {
  base: string;
  endpoint: string;
  needsPageTarget: boolean;
}

/** Normalize HTTP snapshot endpoints and websocket CDP endpoints for attach. */
function browserAttachEndpoint(cdpEndpoint: string): BrowserAttachEndpoint {
  let parsed: URL;
  try {
    parsed = new URL(cdpEndpoint);
  } catch {
    throw new Error('browser_cdp_endpoint_invalid: expected an http(s) or ws(s) CDP endpoint');
  }
  const isHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:';
  const isWebSocket = parsed.protocol === 'ws:' || parsed.protocol === 'wss:';
  if (!isHttp && !isWebSocket) {
    throw new Error('browser_cdp_endpoint_invalid: expected an http(s) or ws(s) CDP endpoint');
  }
  const baseProtocol = parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? 'https:' : 'http:';
  return {
    base: `${baseProtocol}//${parsed.host}`,
    endpoint: parsed.toString(),
    needsPageTarget: isHttp || parsed.pathname.includes('/devtools/browser/'),
  };
}

export function browserAttachEndpointForTest(cdpEndpoint: string): BrowserAttachEndpoint {
  return browserAttachEndpoint(cdpEndpoint);
}

function browserAutomationEndpoint(cdpEndpoint: string | null): BrowserAutomationEndpoint | undefined {
  if (!cdpEndpoint) return undefined;
  const url = new URL(cdpEndpoint);
  const port = Number.parseInt(url.port, 10);
  if (!url.hostname || !Number.isInteger(port) || port < 1 || port > 65_535) return undefined;
  return {
    cdpEndpoint: `${url.protocol}//${url.host}`,
    cdpHost: url.hostname,
    cdpPort: port,
  };
}

export function browserAutomationEndpointForTest(cdpEndpoint: string | null): BrowserAutomationEndpoint | undefined {
  return browserAutomationEndpoint(cdpEndpoint);
}

function browserSnapshotPayload(result: unknown, cdpEndpoint: string | null): Record<string, unknown> {
  return {
    ...(result && typeof result === 'object' && !Array.isArray(result) ? result : { page: result }),
    automation: browserAutomationEndpoint(cdpEndpoint),
  };
}

export function browserSnapshotPayloadForTest(result: unknown, cdpEndpoint: string | null): Record<string, unknown> {
  return browserSnapshotPayload(result, cdpEndpoint);
}

const MACOS_INTERNAL_SPAWN_DISCLAIMED_FLAG = '--internal-spawn-disclaimed';
const MACOS_CODESIGN_PATH = '/usr/bin/codesign';

function macosBrowserDesignatedRequirement(bundleId: string, teamId: string | null): string {
  if (teamId) {
    return appleDesignatedRequirement(bundleId, teamId);
  }
  const literal = /^[A-Za-z][A-Za-z0-9]*$/u.test(bundleId) ? bundleId : `"${bundleId}"`;
  return `identifier ${literal}`;
}

async function pathHasNoSymlinks(targetPath: string): Promise<boolean> {
  if (!isAbsolute(targetPath) || targetPath.includes('\0')) return false;
  const parts = targetPath.split('/').filter(Boolean);
  if (parts.length < 2) return false;
  let cur = '';
  for (let i = 0; i < parts.length; i += 1) {
    cur += `/${parts[i]}`;
    const st = await lstat(cur).catch(() => null);
    if (!st || st.isSymbolicLink()) return false;
    const isLast = i + 1 === parts.length;
    if (isLast ? !st.isFile() : !st.isDirectory()) return false;
  }
  const resolved = await realpath(targetPath).catch(() => null);
  return resolved === targetPath;
}

function unixModeAllowsExec(mode: number, fileUid: number, fileGid: number, uid: number, gid: number): boolean {
  if (uid === 0) return (mode & 0o111) !== 0;
  if (fileUid === uid) return (mode & 0o100) !== 0;
  if (fileGid === gid) return (mode & 0o010) !== 0;
  return (mode & 0o001) !== 0;
}

async function isPathExecutableByUnixUser(targetPath: string, uid: number, gid: number): Promise<boolean> {
  if (!isAbsolute(targetPath)) return false;
  const parts = targetPath.split('/').filter(Boolean);
  if (parts.length === 0) return false;
  const rootMeta = await stat('/').catch(() => null);
  if (!rootMeta || !rootMeta.isDirectory() || !unixModeAllowsExec(rootMeta.mode, rootMeta.uid, rootMeta.gid, uid, gid)) {
    return false;
  }
  let cur = '';
  for (let i = 0; i < parts.length; i += 1) {
    cur += `/${parts[i]}`;
    const st = await stat(cur).catch(() => null);
    if (!st) return false;
    const isLast = i + 1 === parts.length;
    if (isLast ? !st.isFile() : !st.isDirectory()) return false;
    if (!unixModeAllowsExec(st.mode, st.uid, st.gid, uid, gid)) return false;
  }
  return true;
}

export interface MacosBrowserSecurityDeps {
  pathHasNoSymlinks?: (path: string) => Promise<boolean>;
  isExecutable?: (path: string) => Promise<boolean>;
  verifySignature?: (path: string, bundleId: string, teamId: string | null) => Promise<boolean>;
}

async function verifyMacosBrowserSignatureDefault(
  binaryPath: string,
  bundleId: string,
  teamId: string | null,
): Promise<boolean> {
  const req = macosBrowserDesignatedRequirement(bundleId, teamId);
  try {
    await execFileBounded(MACOS_CODESIGN_PATH, ['--verify', `-R=${req}`, binaryPath], 15_000);
    if (teamId) {
      const details = await execFileBounded(MACOS_CODESIGN_PATH, ['-dv', '--verbose=2', binaryPath], 15_000);
      const combined = `${details.stdout}\n${details.stderr}`;
      if (!combined.split(/\r?\n/).some((line) => line.trim() === `TeamIdentifier=${teamId}`)) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

async function verifyMacosBrowserBinaryForDisclaimedSpawn(
  binaryPath: string,
  deps: MacosBrowserSecurityDeps = {},
): Promise<boolean> {
  const spec = findTrustedMacosBrowserSpec(binaryPath);
  if (!spec) return false;
  if (!await (deps.pathHasNoSymlinks ?? pathHasNoSymlinks)(binaryPath)) return false;
  if (!await (deps.isExecutable ?? isExecutableRegularFile)(binaryPath)) return false;
  return await (deps.verifySignature ?? verifyMacosBrowserSignatureDefault)(binaryPath, spec.bundleId, spec.teamId);
}

function macosDisclaimedTrampolineCandidates(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string[] {
  const key = platformArchKey('darwin', process.arch);
  const candidates: Array<string | undefined> = [env.IMCODES_EDGE_BIN?.trim()];
  const bases = [cwd, process.argv[1] ? dirname(resolve(process.argv[1])) : undefined, dirname(process.execPath)];
  for (const base of bases) {
    if (!base) continue;
    candidates.push(
      resolve(base, 'dist', 'edge-helper', key, 'imcodes-edge'),
      resolve(base, 'edge-helper', key, 'imcodes-edge'),
      resolve(base, 'crates', 'imcodes-edge', 'target', 'release', 'imcodes-edge'),
      resolve(base, 'crates', 'imcodes-edge', 'target', 'debug', 'imcodes-edge'),
      resolve(base, '..', '..', 'crates', 'imcodes-edge', 'target', 'release', 'imcodes-edge'),
      resolve(base, '..', '..', 'crates', 'imcodes-edge', 'target', 'debug', 'imcodes-edge'),
    );
  }
  candidates.push(
    CONTROLLED_NODE_MACOS_APP_EXECUTABLE_PATH,
    '/Library/Application Support/imcodes-node/imcodes-node-macos',
    '/usr/local/bin/imcodes-node-macos',
    '/usr/local/bin/imcodes-edge',
    '/opt/homebrew/bin/imcodes-edge',
  );
  const seen = new Set<string>();
  return candidates.filter((c): c is string => Boolean(c && !seen.has(c) && seen.add(c)));
}

async function resolveMacosDisclaimedTrampolineForBrowser(options: {
  aquaUser?: MacosUserSession | null;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
} = {}): Promise<string | null> {
  for (const candidate of macosDisclaimedTrampolineCandidates(options.env, options.cwd)) {
    const canon = await realpath(candidate).catch(() => null);
    if (!canon) continue;
    if (options.aquaUser) {
      if (await isPathExecutableByUnixUser(canon, options.aquaUser.uid, options.aquaUser.gid)) {
        return canon;
      }
    } else if (await isExecutableRegularFile(canon)) {
      return canon;
    }
  }
  return null;
}

export interface MacosBrowserLaunchCommandSpec {
  command: string;
  args: string[];
}

function buildMacosBrowserLaunchCommand(options: {
  browser: string;
  launchArgs: readonly string[];
  uid?: number;
  aquaUser?: MacosUserSession | null;
  trampoline?: string | null;
}): MacosBrowserLaunchCommandSpec {
  const innerExecutable = options.trampoline ?? options.browser;
  const innerArgs = options.trampoline
    ? [MACOS_INTERNAL_SPAWN_DISCLAIMED_FLAG, options.browser, ...options.launchArgs]
    : [...options.launchArgs];
  if (options.uid === 0) {
    if (!options.aquaUser) {
      throw new Error('computer_use_no_active_gui_session');
    }
    return {
      command: MACOS_LAUNCHCTL_PATH,
      args: macosUserSessionLaunchctlArgs(options.aquaUser, {
        executable: innerExecutable,
        args: innerArgs,
        environment: [['PATH', '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin']],
      }),
    };
  }
  return { command: innerExecutable, args: innerArgs };
}

export async function verifyMacosBrowserBinaryForTest(
  binaryPath: string,
  deps?: MacosBrowserSecurityDeps,
): Promise<boolean> {
  return verifyMacosBrowserBinaryForDisclaimedSpawn(binaryPath, deps);
}

export async function buildMacosBrowserLaunchCommandForTest(options: {
  browser: string;
  launchArgs: readonly string[];
  uid?: number;
  aquaUser?: MacosUserSession | null;
  trampoline?: string | null;
  securityDeps?: MacosBrowserSecurityDeps;
}): Promise<MacosBrowserLaunchCommandSpec> {
  const trusted = await verifyMacosBrowserBinaryForDisclaimedSpawn(options.browser, options.securityDeps);
  const trampoline = trusted ? (options.trampoline ?? null) : null;
  return buildMacosBrowserLaunchCommand({ ...options, trampoline });
}

class BrowserUseController {
  private child: ChildProcess | null = null;
  private userDataDir: string | null = null;
  private client: CdpClient | null = null;
  private pendingClient: CdpClient | null = null;
  private starting: Promise<CdpClient> | null = null;
  private startAbort: AbortController | null = null;
  private cdpHttpEndpoint: string | null = null;
  private resourceId: string | null = null;

  constructor(private readonly resourceOwner: SessionResourceOwner | null) {}

  async run(
    tool: ComputerUseToolName,
    args: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ content: ComputerUseContentItem[]; truncated?: boolean; error?: string; timedOut?: boolean }> {
    if (tool === 'browser_close') {
      await this.close();
      return { content: [{ type: 'text', text: 'browser closed' }] };
    }
    throwIfSignalAborted(signal);
    const deadlineMs = Date.now() + timeoutMs;
    const client = await this.ensureClient(args, deadlineMs, signal);
    throwIfSignalAborted(signal);
    if (this.resourceId) await touchSessionResource(this.resourceId);
    if (tool === 'browser_open' || tool === 'browser_navigate') {
      const url = optionalStringArg(args, 'url');
      if (tool === 'browser_navigate' && !url) throw new Error('url_required');
      if (url) await this.navigate(client, url, deadlineMs, signal);
      if (args.returnSnapshotAfter === false) {
        return { content: [{ type: 'text', text: `${tool} completed` }] };
      }
      return this.snapshot(client, args, deadlineMs, signal);
    }
    if (tool === 'browser_snapshot') return this.snapshot(client, args, deadlineMs, signal);
    if (tool === 'browser_click') {
      await this.evalInPage(client, browserSelectorScript(args, 'click'), deadlineMs, signal);
      if (args.returnSnapshotAfter === true && !signal?.aborted && deadlineMs - Date.now() > 100) {
        const snap = await this.snapshot(client, args, deadlineMs, signal);
        return { content: [{ type: 'text', text: 'browser_click completed' }, ...snap.content], ...(snap.truncated ? { truncated: true } : {}) };
      }
      return { content: [{ type: 'text', text: 'browser_click completed' }] };
    }
    if (tool === 'browser_fill') {
      if (typeof args.value !== 'string') throw new Error('value_required');
      await this.evalInPage(client, browserSelectorScript(args, 'fill'), deadlineMs, signal);
      if (args.returnSnapshotAfter === true && !signal?.aborted && deadlineMs - Date.now() > 100) {
        const snap = await this.snapshot(client, args, deadlineMs, signal);
        return { content: [{ type: 'text', text: 'browser_fill completed' }, ...snap.content], ...(snap.truncated ? { truncated: true } : {}) };
      }
      return { content: [{ type: 'text', text: 'browser_fill completed' }] };
    }
    if (tool === 'browser_press') {
      const key = optionalStringArg(args, 'key');
      if (!key) throw new Error('key_required');
      const selector = optionalStringArg(args, 'selector');
      if (selector) await this.evalInPage(client, browserSelectorScript(args, 'focus'), deadlineMs, signal);
      await raceWithAbort(client.call('Input.dispatchKeyEvent', { type: 'keyDown', key }, Math.min(remainingMsOrThrow(deadlineMs), 30_000)), signal);
      await raceWithAbort(client.call('Input.dispatchKeyEvent', { type: 'keyUp', key }, Math.min(remainingMsOrThrow(deadlineMs), 30_000)), signal);
      if (args.returnSnapshotAfter === true && !signal?.aborted && deadlineMs - Date.now() > 100) {
        const snap = await this.snapshot(client, args, deadlineMs, signal);
        return { content: [{ type: 'text', text: 'browser_press completed' }, ...snap.content], ...(snap.truncated ? { truncated: true } : {}) };
      }
      return { content: [{ type: 'text', text: 'browser_press completed' }] };
    }
    if (tool === 'browser_evaluate') {
      const script = optionalStringArg(args, 'script');
      if (!script) throw new Error('script_required');
      const result = await this.evalInPage(client, script, deadlineMs, signal);
      const output = truncateJsonText(result);
      if (args.returnSnapshotAfter === true && !signal?.aborted && deadlineMs - Date.now() > 100) {
        const snap = await this.snapshot(client, args, deadlineMs, signal);
        return {
          content: [{ type: 'text', text: output.text }, ...snap.content],
          ...(output.truncated || snap.truncated ? { truncated: true } : {}),
        };
      }
      return { content: [{ type: 'text', text: output.text }], ...(output.truncated ? { truncated: true } : {}) };
    }
    if (tool === 'browser_batch') {
      return this.runBatch(client, args, deadlineMs, signal);
    }
    throw new Error(`unsupported_browser_tool:${tool}`);
  }

  private async runBatch(
    client: CdpClient,
    args: Record<string, unknown>,
    deadlineMs: number,
    signal?: AbortSignal,
  ): Promise<{ content: ComputerUseContentItem[]; truncated?: boolean; error?: string; timedOut?: boolean }> {
    const steps = Array.isArray(args.steps) ? args.steps as Record<string, unknown>[] : [];
    const returnSnapshotAfter = args.returnSnapshotAfter !== false;
    const retryDelayRange = resolveComputerUseBatchRetryDelayRange(args.retryDelayMs);
    const evalResults: Array<{ step: number; value: unknown }> = [];
    const retriedSteps: Array<{ step: number; attempts: number }> = [];
    let totalAttempts = 0;
    let completedSteps = 0;
    let stoppedEarly = false;
    let stopReason: string | null = null;
    let failedStepIndex: number | null = null;
    let timedOut = false;

    for (let idx = 0; idx < steps.length; idx += 1) {
      if (signal?.aborted) {
        stoppedEarly = true;
        stopReason = `step_failed:${idx}:aborted`;
        failedStepIndex = idx;
        break;
      }
      const remMs = deadlineMs - Date.now();
      if (remMs <= 0) {
        stoppedEarly = true;
        timedOut = true;
        stopReason = 'browser_timeout';
        failedStepIndex = idx;
        break;
      }
      const step = steps[idx]!;
      const stepTool = String(step.tool ?? '');
      const prevStepTool = idx > 0 ? String(steps[idx - 1]?.tool ?? '') : undefined;
      const stepDelayRange = resolveComputerUseBatchStepDelayRange({
        stepIndex: idx,
        stepTool,
        prevStepTool,
        stepDelayBeforeMs: step.delayBeforeMs,
        topLevelStepDelayMs: args.stepDelayMs,
      });
      const stepDelayMs = sampleComputerUseStepDelayMs(stepDelayRange);
      if (stepDelayMs > 0) {
        const waitStatus = await waitBatchStepDelay(stepDelayMs, deadlineMs, signal);
        if (waitStatus === 'aborted') {
          stoppedEarly = true;
          stopReason = `step_failed:${idx}:aborted`;
          failedStepIndex = idx;
          break;
        }
        if (waitStatus === 'deadline') {
          stoppedEarly = true;
          timedOut = true;
          stopReason = 'browser_timeout';
          failedStepIndex = idx;
          break;
        }
      }
      const stepArgs = (step.arguments && typeof step.arguments === 'object' && !Array.isArray(step.arguments)
        ? step.arguments
        : {}) as Record<string, unknown>;
      const explicitRetries = resolveComputerUseBatchExplicitRetries({
        stepRetries: step.retries,
        topLevelStepRetries: args.stepRetries,
      });

      let stepAttempts = 0;
      let stepSucceeded = false;
      while (true) {
        stepAttempts += 1;
        totalAttempts += 1;
        let stepHitBatchDeadline = false;
        try {
          if (stepTool === 'sleep') {
            const ms = Number(stepArgs.ms ?? step.ms);
            const sleepRemMs = deadlineMs - Date.now();
            if (sleepRemMs < ms) {
              if (sleepRemMs > 0) await sleepCancellable(sleepRemMs, signal);
              stoppedEarly = true;
              timedOut = true;
              stopReason = 'browser_timeout';
              failedStepIndex = idx;
              break;
            }
            await sleepCancellable(ms, signal);
          } else if (stepTool === 'browser_navigate') {
            const url = optionalStringArg(stepArgs, 'url');
            if (!url) throw new Error('url_required');
            await this.navigate(client, url, deadlineMs, signal);
          } else if (stepTool === 'browser_wait_for') {
            const waitMs = boundedInteger(stepArgs.timeoutMs, COMPUTER_USE_BROWSER_WAIT_DEFAULT_MS, COMPUTER_USE_BROWSER_WAIT_MAX_MS);
            const pollMs = typeof stepArgs.pollIntervalMs === 'number' ? Math.min(Math.max(Math.round(stepArgs.pollIntervalMs), 25), 1_000) : 50;
            const waitDeadline = Math.min(deadlineMs, Date.now() + Math.max(waitMs, COMPUTER_USE_BROWSER_WAIT_MIN_MS));
            const script = browserWaitCheckScript(stepArgs);
            let matched = false;
            while (true) {
              throwIfSignalAborted(signal);
              if (Date.now() >= waitDeadline || Date.now() >= deadlineMs) {
                const target = optionalStringArg(stepArgs, 'selector') ?? optionalStringArg(stepArgs, 'text') ?? 'target';
                throw new Error(`wait_timeout:${target}`);
              }
              let found: unknown;
              try {
                found = await this.evalInPage(client, script, waitDeadline, signal);
              } catch (waitErr) {
                const waitMsg = waitErr instanceof Error ? waitErr.message : String(waitErr);
                if (isCdpTimeoutBatchError(waitMsg)) {
                  if (waitDeadline >= deadlineMs || Date.now() >= deadlineMs) {
                    stepHitBatchDeadline = true;
                  }
                  const target = optionalStringArg(stepArgs, 'selector') ?? optionalStringArg(stepArgs, 'text') ?? 'target';
                  throw new Error(`wait_timeout:${target}`);
                }
                throw waitErr;
              }
              if (found === true) { matched = true; break; }
              const now = Date.now();
              if (now >= waitDeadline || now >= deadlineMs) {
                const target = optionalStringArg(stepArgs, 'selector') ?? optionalStringArg(stepArgs, 'text') ?? 'target';
                throw new Error(`wait_timeout:${target}`);
              }
              await sleepCancellable(Math.min(pollMs, waitDeadline - now), signal);
            }
            if (!matched) throw new Error('wait_timeout');
          } else if (stepTool === 'browser_click') {
            await this.evalInPage(client, browserSelectorScript(stepArgs, 'click'), deadlineMs, signal);
          } else if (stepTool === 'browser_fill') {
            if (typeof stepArgs.value !== 'string') throw new Error('value_required');
            await this.evalInPage(client, browserSelectorScript(stepArgs, 'fill'), deadlineMs, signal);
          } else if (stepTool === 'browser_press') {
            const key = optionalStringArg(stepArgs, 'key');
            if (!key) throw new Error('key_required');
            if (optionalStringArg(stepArgs, 'selector') || optionalStringArg(stepArgs, 'text')) {
              await this.evalInPage(client, browserSelectorScript(stepArgs, 'focus'), deadlineMs, signal);
            }
            await raceWithAbort(client.call('Input.dispatchKeyEvent', { type: 'keyDown', key }, Math.min(remainingMsOrThrow(deadlineMs), 30_000)), signal);
            await raceWithAbort(client.call('Input.dispatchKeyEvent', { type: 'keyUp', key }, Math.min(remainingMsOrThrow(deadlineMs), 30_000)), signal);
          } else if (stepTool === 'browser_evaluate') {
            const script = optionalStringArg(stepArgs, 'script');
            if (!script) throw new Error('script_required');
            const value = await this.evalInPage(client, script, deadlineMs, signal);
            evalResults.push({ step: idx, value });
          } else {
            throw new Error(`unsupported_step_tool:${stepTool}`);
          }
          stepSucceeded = true;
          completedSteps += 1;
          break;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const maxRetries = resolveComputerUseBatchStepMaxRetries({
            stepTool,
            explicitRetries,
            error: msg,
          });
          if (!signal?.aborted && !stepHitBatchDeadline && stepAttempts <= maxRetries) {
            const retryDelayMs = sampleComputerUseStepDelayMs(retryDelayRange);
            const minStepMarginMs = computerUseBatchMinRetryStepMarginMs(stepTool, stepArgs);
            const remBeforeRetry = deadlineMs - Date.now();
            if (remBeforeRetry > retryDelayMs + minStepMarginMs) {
              if (retryDelayMs > 0) {
                const waitStatus = await waitBatchStepDelay(retryDelayMs, deadlineMs, signal);
                if (waitStatus === 'aborted') {
                  stoppedEarly = true;
                  stopReason = `step_failed:${idx}:aborted`;
                  failedStepIndex = idx;
                  break;
                }
                if (waitStatus === 'deadline') {
                  stoppedEarly = true;
                  timedOut = true;
                  stopReason = 'browser_timeout';
                  failedStepIndex = idx;
                  break;
                }
              }
              if (signal?.aborted) {
                stoppedEarly = true;
                stopReason = `step_failed:${idx}:aborted`;
                failedStepIndex = idx;
                break;
              }
              if (deadlineMs - Date.now() <= minStepMarginMs) {
                stoppedEarly = true;
                timedOut = true;
                stopReason = 'browser_timeout';
                failedStepIndex = idx;
                break;
              }
              continue;
            }
          }
          stoppedEarly = true;
          if (msg === 'browser_timeout'
            || isCdpTimeoutBatchError(msg)
            || stepHitBatchDeadline
            || (extractLeadingBatchErrorCode(msg) === 'wait_timeout' && deadlineMs - Date.now() <= 0)) {
            timedOut = true;
          }
          stopReason = `step_failed:${idx}:${msg}`;
          failedStepIndex = idx;
          break;
        }
      }
      if (stepAttempts > 1) {
        retriedSteps.push({ step: idx, attempts: stepAttempts });
      }
      if (!stepSucceeded) break;
    }

    const summary = serializeBoundedBatchSummary({
      ok: !stoppedEarly,
      stoppedEarly,
      stopReason,
      completedSteps,
      totalSteps: steps.length,
      failedStepIndex,
      evaluateResults: evalResults,
      ...(retriedSteps.length > 0 ? { retriedSteps, totalAttempts } : {}),
    });
    const content: ComputerUseContentItem[] = [{ type: 'text', text: summary.text }];
    let truncated = summary.truncated;
    const remAfter = deadlineMs - Date.now();
    if (returnSnapshotAfter && !timedOut && !signal?.aborted && remAfter > 100) {
      try {
        const snap = await this.snapshot(client, args, deadlineMs, signal);
        truncated ||= snap.truncated === true;
        content.push(...snap.content);
      } catch {
        // Ignore trailing snapshot error on batch summary.
      }
    }
    return {
      content,
      ...(truncated ? { truncated: true } : {}),
      ...(stoppedEarly ? { error: stopReason ?? 'browser_batch_stopped_early', timedOut } : {}),
    };
  }

  private async ensureClient(args: Record<string, unknown>, deadlineMs: number, signal?: AbortSignal): Promise<CdpClient> {
    throwIfSignalAborted(signal);
    remainingMsOrThrow(deadlineMs);
    if (this.client) return this.client;
    if (this.starting) return raceWithAbort(this.starting, signal);
    const startAbort = new AbortController();
    this.startAbort = startAbort;
    const onCallerAbort = () => startAbort.abort(signal?.reason ?? new Error('aborted'));
    if (signal) {
      if (signal.aborted) onCallerAbort();
      else signal.addEventListener('abort', onCallerAbort, { once: true });
    }
    this.starting = this.start(args, deadlineMs, startAbort.signal);
    try {
      return await this.starting;
    } finally {
      if (signal) signal.removeEventListener('abort', onCallerAbort);
      if (this.startAbort === startAbort) this.startAbort = null;
      this.starting = null;
    }
  }

  private async start(args: Record<string, unknown>, deadlineMs: number, signal?: AbortSignal): Promise<CdpClient> {
    throwIfSignalAborted(signal);
    const cdpEndpoint = optionalStringArg(args, 'cdpEndpoint');
    if (cdpEndpoint) return this.attach(cdpEndpoint, args, deadlineMs, signal);

    const browser = await firstExistingBrowser(args);
    throwIfSignalAborted(signal);
    remainingMsOrThrow(deadlineMs);
    let macosAquaUser: MacosUserSession | null = null;
    const isDarwin = process.platform === 'darwin';
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    if (isDarwin && uid === 0) {
      macosAquaUser = await resolveMacosUserSession();
      throwIfSignalAborted(signal);
      remainingMsOrThrow(deadlineMs);
      this.userDataDir = await mkdtemp(join(macosAquaUser.tempDir, 'imcodes-browser-'));
      await chmod(this.userDataDir, 0o700);
      await chown(this.userDataDir, macosAquaUser.uid, macosAquaUser.gid);
    } else {
      this.userDataDir = await mkdtemp(join(tmpdir(), 'imcodes-browser-'));
    }
    try {
      // Pin a known port instead of `--remote-debugging-port=0`; see
      // `reserveFreePort` for why the DevToolsActivePort handshake is unusable
      // for confined (snap/flatpak/container) browsers.
      const port = await reserveFreePort();
      throwIfSignalAborted(signal);
      const launchArgs = browserLaunchArgs(this.userDataDir, args, process.platform, process.env, port);
      let spawnExe = browser;
      let spawnArgs = launchArgs;
      let usedDisclaimedTrampoline = false;
      if (isDarwin) {
        const trusted = await verifyMacosBrowserBinaryForDisclaimedSpawn(browser);
        const trampoline = trusted
          ? await resolveMacosDisclaimedTrampolineForBrowser({ aquaUser: macosAquaUser })
          : null;
        usedDisclaimedTrampoline = Boolean(trampoline);
        const spec = buildMacosBrowserLaunchCommand({
          browser,
          launchArgs,
          uid,
          aquaUser: macosAquaUser,
          trampoline,
        });
        spawnExe = spec.command;
        spawnArgs = spec.args;
      }
      const base = `http://127.0.0.1:${port}`;
      let browserUserAgent: string;
      try {
        browserUserAgent = await this.spawnAndWaitForCdp(spawnExe, spawnArgs, base, deadlineMs, signal);
      } catch (spawnErr) {
        if (
          !usedDisclaimedTrampoline
          || signal?.aborted
          || !(spawnErr instanceof Error)
          || !spawnErr.message.startsWith('browser_process_exited_before_cdp:')
        ) {
          throw spawnErr;
        }
        // Older installed imcodes-node-macos trampolines reject browsers with exit code 2
        // (unverified_target_binary); fall back to direct browser launch rather than stalling.
        const fallbackSpec = buildMacosBrowserLaunchCommand({
          browser,
          launchArgs,
          uid,
          aquaUser: macosAquaUser,
          trampoline: null,
        });
        browserUserAgent = await this.spawnAndWaitForCdp(
          fallbackSpec.command,
          fallbackSpec.args,
          base,
          deadlineMs,
          signal,
        );
      }
      const target = await this.newPageTarget(base, 'about:blank', deadlineMs, signal);
      const client = await this.connectPage(
        target.webSocketDebuggerUrl,
        args,
        deadlineMs,
        browserUserAgent,
        signal,
      );
      this.cdpHttpEndpoint = base;
      return client;
    } catch (error) {
      // NEVER leak the spawned browser tree: a failed startup previously left
      // the whole chrome process group alive, holding its port and profile dir,
      // and every retry stacked another one.
      await this.close().catch(() => {});
      throw error;
    }
  }

  private async spawnAndWaitForCdp(
    spawnExe: string,
    spawnArgs: string[],
    base: string,
    deadlineMs: number,
    signal?: AbortSignal,
  ): Promise<string> {
    const child = spawn(spawnExe, spawnArgs, {
      windowsHide: true,
      stdio: 'ignore',
      detached: process.platform !== 'win32',
    });
    this.child = child;
    let exitedReason: string | null = null;
    if (this.resourceOwner && child.pid) {
      try {
        this.resourceId = await registerBrowserProcessResource(this.resourceOwner, child.pid);
      } catch (error) {
        child.kill();
        if (this.child === child) this.child = null;
        throw error;
      }
    }
    child.once('error', (err) => {
      if (!exitedReason) {
        exitedReason = `browser_process_exited_before_cdp:spawn_error:${err instanceof Error ? err.message : String(err)}`;
      }
      if (this.child === child) this.child = null;
      void this.releaseResource();
    });
    child.once('exit', (code, sig) => {
      if (!exitedReason) {
        exitedReason = `browser_process_exited_before_cdp:${code !== null ? `code_${code}` : `signal_${sig ?? 'unknown'}`}`;
      }
      if (this.child === child) {
        this.client?.close();
        this.client = null;
        this.cdpHttpEndpoint = null;
        this.child = null;
      }
      void this.releaseResource();
    });
    return this.waitForCdp(base, Math.min(deadlineMs, Date.now() + 30_000), signal, () => exitedReason);
  }

  /** Attach to an already-running browser over CDP. */
  private async attach(cdpEndpoint: string, args: Record<string, unknown>, deadlineMs: number, signal?: AbortSignal): Promise<CdpClient> {
    throwIfSignalAborted(signal);
    const parsedEndpoint = browserAttachEndpoint(cdpEndpoint);
    const { base } = parsedEndpoint;
    const browserUserAgent = await this.waitForCdp(base, Math.min(deadlineMs, Date.now() + 10_000), signal).catch((err) => {
      if (signal?.aborted || (err instanceof Error && err.message === 'aborted')) throw err;
      return '';
    });
    throwIfSignalAborted(signal);
    remainingMsOrThrow(deadlineMs);
    let endpoint = parsedEndpoint.endpoint;
    // A browser-level endpoint (`/devtools/browser/<id>`) carries only the
    // Browser/Target domains — `Page.navigate` does not exist on it. Open a real
    // page target so the page-level tools work against an attached browser.
    // Snapshot automation.cdpEndpoint is an HTTP base and needs the same page
    // target step; passing it straight to WebSocket yields a misleading 404.
    if (parsedEndpoint.needsPageTarget) {
      const target = await this.newPageTarget(base, 'about:blank', deadlineMs, signal);
      endpoint = target.webSocketDebuggerUrl;
    }
    const client = await this.connectPage(
      endpoint,
      args,
      deadlineMs,
      browserUserAgent,
      signal,
    );
    this.cdpHttpEndpoint = base;
    return client;
  }

  private async connectPage(
    wsUrl: string,
    args: Record<string, unknown>,
    deadlineMs: number,
    browserUserAgent: string,
    signal?: AbortSignal,
  ): Promise<CdpClient> {
    throwIfSignalAborted(signal);
    const client = new CdpClient(wsUrl);
    this.pendingClient = client;
    let handedOff = false;
    try {
      await raceWithAbort(client.connect(Math.min(remainingMsOrThrow(deadlineMs), 30_000)), signal, () => client.close());
      await raceWithAbort(
        client.call('Page.enable', {}, Math.min(remainingMsOrThrow(deadlineMs), 30_000)),
        signal,
        () => client.close(),
      ).catch((err) => {
        if (signal?.aborted || isCdpAbortOrClosedError(err) || (err instanceof Error && /timeout/i.test(err.message))) throw err;
      });
      throwIfSignalAborted(signal);
      await this.applyNormalUserAgent(client, args, browserUserAgent, deadlineMs, signal);
      throwIfSignalAborted(signal);
      handedOff = true;
      this.client = client;
      return client;
    } finally {
      if (this.pendingClient === client) this.pendingClient = null;
      if (!handedOff) client.close();
    }
  }

  /**
   * GUARANTEE a non-headless User-Agent on the live page, then VERIFY it.
   *
   * Headless Chrome advertises `HeadlessChrome/<v>`, which bot filters read as an
   * automation tell — Google and DuckDuckGo both answer a CAPTCHA instead of
   * content. Every step here is fail-closed on purpose:
   *   - the UA source falls back to the page itself, so a `/json/version` that
   *     omits the header cannot silently skip the override;
   *   - the override is NOT swallowed — `Emulation` is the canonical domain and
   *     `Network` its legacy alias, and both failing is a hard error;
   *   - the result is read back from the page, so an override that reports
   *     success but does not apply still fails loudly instead of leaving the
   *     tell in place.
   */
  private async applyNormalUserAgent(
    client: CdpClient,
    args: Record<string, unknown>,
    browserUserAgent: string,
    deadlineMs: number,
    signal?: AbortSignal,
  ): Promise<string> {
    const pageUserAgent = async (): Promise<string> => String(
      await this.evalInPage(client, 'navigator.userAgent', deadlineMs, signal).catch((err) => {
        if (signal?.aborted || isCdpAbortOrClosedError(err) || (err instanceof Error && /timeout/i.test(err.message))) throw err;
        return '';
      }) ?? '',
    );
    const source = optionalStringArg(args, 'userAgent') ?? (browserUserAgent || await pageUserAgent());
    const userAgent = normalizeBrowserUserAgent(source);
    if (!userAgent) throw new Error('browser_user_agent_unavailable');
    const userAgentMetadata = buildBrowserUserAgentMetadata(userAgent);
    const isFatalCdpErr = (err: unknown): boolean => Boolean(
      signal?.aborted
      || isCdpAbortOrClosedError(err)
      || (err instanceof Error && /timeout/i.test(err.message)),
    );
    await raceWithAbort(
      client.call(
        'Emulation.setUserAgentOverride',
        { userAgent, ...(userAgentMetadata ? { userAgentMetadata } : {}) },
        Math.min(remainingMsOrThrow(deadlineMs), 30_000),
      ).catch((err) => {
        if (isFatalCdpErr(err)) throw err;
        if (userAgentMetadata) {
          return client.call('Emulation.setUserAgentOverride', { userAgent }, Math.min(remainingMsOrThrow(deadlineMs), 30_000))
            .catch((retryErr) => {
              if (isFatalCdpErr(retryErr)) throw retryErr;
              return client.call('Network.setUserAgentOverride', { userAgent }, Math.min(remainingMsOrThrow(deadlineMs), 30_000));
            });
        }
        return client.call('Network.setUserAgentOverride', { userAgent }, Math.min(remainingMsOrThrow(deadlineMs), 30_000));
      }),
      signal,
      () => client.close(),
    );
    const effective = await pageUserAgent();
    if (/headless/i.test(effective)) throw new Error(`browser_user_agent_override_failed:${effective}`);
    return userAgent;
  }

  /**
   * Poll the CDP HTTP endpoint until the browser is listening, and return the
   * User-Agent it reports. Replaces the DevToolsActivePort file handshake: the
   * port is ours, so readiness is just "does /json/version answer".
   */
  private async waitForCdp(
    base: string,
    deadline: number,
    signal?: AbortSignal,
    getEarlyExitReason?: () => string | null,
  ): Promise<string> {
    while (Date.now() < deadline) {
      throwIfSignalAborted(signal);
      const earlyExit = getEarlyExitReason?.() ?? null;
      const rem = deadline - Date.now();
      const combined = combinedFetchSignal(rem, signal);
      let version: Record<string, unknown> | null = null;
      try {
        version = await fetch(`${base}/json/version`, { signal: combined.signal })
          .then(async (response) => (response.ok ? await response.json() as Record<string, unknown> : null))
          .catch(() => null);
      } finally {
        combined.cleanup();
      }
      throwIfSignalAborted(signal);
      if (version) {
        const userAgent = version['User-Agent'];
        return typeof userAgent === 'string' ? userAgent : '';
      }
      if (earlyExit) {
        throw new Error(earlyExit);
      }
      const sleepMs = Math.min(100, Math.max(0, deadline - Date.now()));
      if (sleepMs > 0) await sleepCancellable(sleepMs, signal);
    }
    throwIfSignalAborted(signal);
    throw new Error('browser_debug_port_unavailable');
  }

  private async newPageTarget(base: string, url: string, deadlineMs: number, signal?: AbortSignal): Promise<{ webSocketDebuggerUrl: string }> {
    throwIfSignalAborted(signal);
    const rem = remainingMsOrThrow(deadlineMs);
    const combined = combinedFetchSignal(rem, signal);
    let response: Response;
    try {
      response = await fetch(`${base}/json/new?${encodeURIComponent(url)}`, {
        method: 'PUT',
        signal: combined.signal,
      });
    } catch (err) {
      if (signal?.aborted) throw new Error('aborted');
      throw err;
    } finally {
      combined.cleanup();
    }
    if (!response.ok) throw new Error(`browser_target_failed:${response.status}`);
    const json = await response.json() as { webSocketDebuggerUrl?: unknown };
    if (typeof json.webSocketDebuggerUrl !== 'string') throw new Error('browser_target_missing_ws');
    return { webSocketDebuggerUrl: json.webSocketDebuggerUrl };
  }

  private async navigate(client: CdpClient, url: string, deadlineMs: number, signal?: AbortSignal): Promise<void> {
    throwIfSignalAborted(signal);
    const prevUrlRaw = await this.evalInPage(client, 'location.href', deadlineMs, signal).catch((err) => {
      if (signal?.aborted || (err instanceof Error && err.message === 'aborted')) throw err;
      return null;
    });
    const prevUrl = typeof prevUrlRaw === 'string' ? prevUrlRaw : null;
    const isSameDocumentHash = (() => {
      if (!prevUrl || !url.includes('#')) return false;
      try {
        const a = new URL(prevUrl);
        const b = new URL(url, prevUrl);
        return a.origin === b.origin && a.pathname === b.pathname && a.search === b.search && b.hash.length > 0;
      } catch {
        return false;
      }
    })();

    const wait = client.waitForEvent('Page.loadEventFired', Math.min(remainingMsOrThrow(deadlineMs), 30_000));
    let navRes: { frameId?: unknown; loaderId?: unknown; errorText?: unknown } | undefined;
    try {
      navRes = await raceWithAbort(
        client.call('Page.navigate', { url }, Math.min(remainingMsOrThrow(deadlineMs), 30_000)),
        signal,
        () => wait.cancel(),
      ) as {
        frameId?: unknown;
        loaderId?: unknown;
        errorText?: unknown;
      } | undefined;
    } catch (err) {
      wait.cancel();
      throw err;
    }
    if (typeof navRes?.errorText === 'string' && navRes.errorText.trim().length > 0) {
      wait.cancel();
      throw new Error(`browser_navigation_failed:${navRes.errorText.trim()}`);
    }
    if (isSameDocumentHash && typeof navRes?.loaderId !== 'string') {
      wait.cancel();
      return;
    }
    const outcome = await raceWithAbort(wait.promise, signal, () => wait.cancel());
    if (outcome.status === 'closed') {
      throw outcome.error;
    }
    if (outcome.status === 'timeout') {
      throw new Error(deadlineMs - Date.now() <= 0 ? 'browser_timeout' : 'browser_navigation_timeout');
    }
  }

  private async evalInPage(client: CdpClient, expression: string, deadlineMs: number, signal?: AbortSignal): Promise<unknown> {
    throwIfSignalAborted(signal);
    return raceWithAbort(evaluateBrowserExpression(client, expression, remainingMsOrThrow(deadlineMs)), signal);
  }

  private async snapshot(client: CdpClient, args: Record<string, unknown>, deadlineMs: number, signal?: AbortSignal): Promise<{ content: ComputerUseContentItem[]; truncated?: boolean }> {
    const textLimitRaw = args.textLimit;
    const textLimit = typeof textLimitRaw === 'number' && Number.isFinite(textLimitRaw)
      ? Math.min(Math.max(Math.round(textLimitRaw), 1_000), COMPUTER_USE_MAX_TEXT_BYTES)
      : 32_000;
    const maxNodes = typeof args.maxNodes === 'number' && Number.isInteger(args.maxNodes)
      ? boundedInteger(args.maxNodes, COMPUTER_USE_BROWSER_SNAPSHOT_DEFAULT_MAX_NODES, COMPUTER_USE_STATE_MAX_NODES)
      : COMPUTER_USE_BROWSER_SNAPSHOT_DEFAULT_MAX_NODES;
    const maxDepth = typeof args.maxDepth === 'number' && Number.isInteger(args.maxDepth)
      ? boundedInteger(args.maxDepth, COMPUTER_USE_STATE_MAX_DEPTH, COMPUTER_USE_STATE_MAX_DEPTH)
      : null;
    const result = await this.evalInPage(client, `(() => {
      const root = document.body || document.documentElement;
      const depthOf = (el) => {
        let d = 0;
        let cur = el;
        while (cur && cur !== root && cur.parentElement) {
          d += 1;
          cur = cur.parentElement;
        }
        return d;
      };
      const rawMatched = Array.from(document.querySelectorAll('a,button,input,textarea,select,[role="button"],[role="link"]'));
      const maxDepthLimit = ${maxDepth === null ? 'null' : String(maxDepth)};
      const filtered = maxDepthLimit === null ? rawMatched : rawMatched.filter((el) => depthOf(el) <= maxDepthLimit);
      const depthOmitted = rawMatched.length - filtered.length;
      const kept = filtered.slice(0, ${maxNodes});
      const omittedElements = depthOmitted + (filtered.length - kept.length);
      const elements = kept.map((el) => ({
        tag: el.tagName.toLowerCase(),
        text: (el.innerText || el.textContent || '').trim().slice(0, 160),
        aria: el.getAttribute('aria-label') || '',
        role: el.getAttribute('role') || '',
        placeholder: el.getAttribute('placeholder') || '',
        type: el.getAttribute('type') || '',
        id: el.id || '',
        name: el.getAttribute('name') || '',
        href: el.href || '',
      }));
      return {
        url: location.href,
        title: document.title,
        visibleText: (document.body?.innerText || '').slice(0, ${textLimit}),
        elements,
        ...(omittedElements > 0 ? { elementsTruncated: true, omittedElements } : {}),
      };
    })()`, deadlineMs, signal);
    const elementsTruncated = Boolean(
      result
      && typeof result === 'object'
      && !Array.isArray(result)
      && (result as { elementsTruncated?: unknown }).elementsTruncated === true,
    );
    const output = truncateJsonText(browserSnapshotPayload(result, this.cdpHttpEndpoint));
    const screenshot = await captureBrowserViewport(client, args, deadlineMs, { isAbsoluteDeadline: true, signal });
    return {
      content: [
        { type: 'text', text: output.text },
        ...(screenshot.item ? [screenshot.item] : []),
      ],
      ...(output.truncated || screenshot.truncated || elementsTruncated ? { truncated: true } : {}),
    };
  }

  async close(): Promise<void> {
    this.startAbort?.abort(new Error('browser_cdp_closed'));
    this.pendingClient?.close();
    this.pendingClient = null;
    const activeClient = this.client;
    this.client = null;
    if (activeClient && this.child) {
      await activeClient.call('Browser.close', {}, 800).catch(() => {});
    }
    activeClient?.close();
    this.cdpHttpEndpoint = null;
    const child = this.child;
    this.child = null;
    await this.releaseResource();
    if (child) {
      if (process.platform !== 'win32' && child.pid) {
        try { process.kill(-child.pid, 'SIGTERM'); } catch {}
      }
      child.kill();
    }
    const dir = this.userDataDir;
    this.userDataDir = null;
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }

  private async releaseResource(): Promise<void> {
    const resourceId = this.resourceId;
    this.resourceId = null;
    if (resourceId && this.resourceOwner) {
      await releaseSessionResource(resourceId, this.resourceOwner).catch(() => {});
    }
  }
}

const browserUseControllers = new Map<string, BrowserUseController>();

function browserUseController(owner: SessionResourceOwner | null): BrowserUseController {
  const key = computerUseOwnerKey(owner);
  let controller = browserUseControllers.get(key);
  if (!controller) {
    controller = new BrowserUseController(owner);
    browserUseControllers.set(key, controller);
  }
  if (owner) ensureComputerUseExpirySweep();
  return controller;
}

export async function closeComputerUseRuntimeForProcessExit(): Promise<void> {
  await mcpClient?.close();
  mcpClient = null;
  mcpClientBinary = '';
  mcpClientBinaryIdentity = '';
  mcpClientOwnerKey = '';
  fastPointerClient?.close();
  fastPointerClient = null;
  await Promise.all([...browserUseControllers.values()].map((controller) => controller.close()));
  browserUseControllers.clear();
  stopComputerUseExpirySweep?.();
  stopComputerUseExpirySweep = null;
}

async function runBrowserUseTool(request: ComputerUseRequest, timeoutMs: number, started: number, signal?: AbortSignal): Promise<ComputerUseResult> {
  try {
    throwIfSignalAborted(signal);
    const owner = request.resourceOwner ?? sessionResourceOwnerFromEnv();
    const result = await browserUseController(owner).run(request.tool, request.arguments ?? {}, timeoutMs, signal) as {
      content: ComputerUseContentItem[];
      truncated?: boolean;
      error?: string;
      timedOut?: boolean;
    };
    if (result.error) {
      const normalized = normalizeError(result.error, request.tool);
      return {
        correlationId: request.correlationId,
        ok: false,
        tool: request.tool,
        content: result.content,
        durationMs: Date.now() - started,
        error: normalized.error,
        ...(result.timedOut ? { timedOut: true } : {}),
        ...(result.truncated || normalized.truncated ? { truncated: true } : {}),
      };
    }
    return {
      correlationId: request.correlationId,
      ok: true,
      tool: request.tool,
      content: result.content,
      durationMs: Date.now() - started,
      ...(result.truncated ? { truncated: true } : {}),
    };
  } catch (error) {
    const normalized = normalizeError(error instanceof Error ? error.message : String(error), request.tool);
    return {
      correlationId: request.correlationId,
      ok: false,
      tool: request.tool,
      content: [],
      durationMs: Date.now() - started,
      error: normalized.error,
      ...(normalized.truncated ? { truncated: true } : {}),
    };
  }
}

function extractMcpTextItems(parsed: unknown): string {
  const rawContent = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as { content?: unknown }).content
    : undefined;
  if (!Array.isArray(rawContent)) return '';
  return rawContent
    .flatMap((item) => (
      item && typeof item === 'object' && !Array.isArray(item)
      && (item as { type?: unknown }).type === 'text'
      && typeof (item as { text?: unknown }).text === 'string'
        ? [(item as { text: string }).text]
        : []
    ))
    .join('\n');
}

type ForegroundContext = { app?: string; appId?: string; windowTitle?: string; windowId?: number };

function splitStatusAndWindow(inner: string): { metaTokens: string[]; windowTitle?: string } {
  const trimmed = inner.trim();
  const lower = trimmed.toLowerCase();
  let winIdx = -1;
  if (lower.startsWith('window=')) {
    winIdx = 0;
  } else {
    const m = /[,;]\s*window=/iu.exec(trimmed);
    if (m) winIdx = m.index;
  }
  const metaPart = (winIdx >= 0 ? trimmed.slice(0, winIdx) : trimmed).trim();
  const winPart = winIdx >= 0
    ? trimmed.slice(winIdx).replace(/^[,;\s]*window=/iu, '').trim()
    : undefined;
  const metaTokens = metaPart
    ? metaPart.split(/[,;]+/u).map((t) => t.trim().toLowerCase()).filter(Boolean)
    : [];
  return { metaTokens, ...(winPart !== undefined ? { windowTitle: winPart } : {}) };
}

function isValidStatusToken(tok: string): boolean {
  return tok === 'frontmost'
    || tok === 'active'
    || tok === 'focused'
    || tok === 'running'
    || tok === 'inactive'
    || tok === 'hidden'
    || tok === 'background'
    || /^pid=\d+$/u.test(tok)
    || tok.startsWith('last-used=')
    || tok.startsWith('uses=');
}

type ParsedTrailingStatusTag = {
  prefix: string;
  isActiveFlag: boolean;
  isExcluded: boolean;
  hasRunning: boolean;
  hasPid: boolean;
  windowTitle?: string;
};

function parseListAppsTrailingTag(line: string): ParsedTrailingStatusTag | null {
  const trimmed = line.trim();
  const openCh = trimmed.endsWith(']') ? '[' : trimmed.endsWith(')') ? '(' : null;
  if (!openCh) return null;
  let pos = 0;
  while (pos < trimmed.length) {
    const openIdx = trimmed.indexOf(openCh, pos);
    if (openIdx < 0 || openIdx >= trimmed.length - 1) break;
    pos = openIdx + 1;
    if (openIdx > 0 && !/\s/u.test(trimmed[openIdx - 1]!)) continue;
    const inner = trimmed.slice(openIdx + 1, -1).trim();
    if (!inner) continue;
    const { metaTokens, windowTitle: rawWindow } = splitStatusAndWindow(inner);
    if (metaTokens.length === 0 || !metaTokens.every(isValidStatusToken)) {
      continue;
    }
    const isActiveFlag = metaTokens.some((t) => t === 'frontmost' || t === 'active' || t === 'focused');
    const isExcluded = metaTokens.some((t) => t === 'inactive' || t === 'hidden' || t === 'background');
    const hasRunning = metaTokens.includes('running');
    const hasPid = metaTokens.some((t) => t.startsWith('pid='));
    const unquoted = rawWindow !== undefined ? unquoteWindowTitle(rawWindow) : '';
    const windowTitle = unquoted && unquoted.toLowerCase() !== 'untitled' ? unquoted : undefined;
    return {
      prefix: trimmed.slice(0, openIdx).trim(),
      isActiveFlag,
      isExcluded,
      hasRunning,
      hasPid,
      ...(windowTitle ? { windowTitle } : {}),
    };
  }
  return null;
}

function stripTrailingAppStatusTags(line: string): { text: string; isActiveFlag: boolean } {
  let s = line.trim();
  let isActiveFlag = false;
  while (true) {
    const tag = parseListAppsTrailingTag(s);
    if (!tag) break;
    if (tag.isActiveFlag) isActiveFlag = true;
    s = tag.prefix;
  }
  return { text: s.trim(), isActiveFlag };
}

function splitAppDisplayAndId(raw: string): { app: string; appId?: string } {
  const trimmed = raw.trim();
  for (const sep of [' \u2014 ', ' -- ']) {
    const idx = trimmed.indexOf(sep);
    if (idx >= 0) {
      const left = trimmed.slice(0, idx).trim();
      const right = trimmed.slice(idx + sep.length).trim();
      if (left) {
        return { app: left, ...(right ? { appId: right } : {}) };
      }
    }
  }
  return { app: trimmed };
}

function extractRunningWindowCandidate(line: string): ForegroundContext | null {
  const tag = parseListAppsTrailingTag(line);
  if (!tag || !tag.hasRunning || !tag.hasPid || tag.isExcluded || !tag.prefix) return null;
  const parsed = splitAppDisplayAndId(tag.prefix);
  if (!parsed.app) return null;
  return {
    app: parsed.app,
    ...(parsed.appId ? { appId: parsed.appId } : {}),
    ...(tag.windowTitle ? { windowTitle: tag.windowTitle } : {}),
  };
}

function unquoteWindowTitle(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function foregroundMatchesAppName(ctx: ForegroundContext, candidate: string): boolean {
  const target = candidate.trim().toLowerCase();
  if (!target) return false;
  return ctx.app?.trim().toLowerCase() === target || ctx.appId?.trim().toLowerCase() === target;
}

function foregroundIdentitiesConflict(a: ForegroundContext, b: ForegroundContext): boolean {
  const aVals = [a.app, a.appId].map((x) => x?.trim().toLowerCase()).filter(Boolean) as string[];
  const bVals = [b.app, b.appId].map((x) => x?.trim().toLowerCase()).filter(Boolean) as string[];
  if (aVals.length === 0 || bVals.length === 0) return false;
  return !aVals.some((av) => bVals.includes(av));
}

function parseForegroundContextFromListApps(text: string): ForegroundContext {
  const trimmed = text.trim();
  if (!trimmed) return {};
  try {
    const json = JSON.parse(trimmed) as unknown;
    if (Array.isArray(json)) {
      const active = json.find((e) => e && typeof e === 'object' && (e.isActive === true || e.active === true || e.frontmost === true || e.focused === true)) as Record<string, unknown> | undefined;
      if (active) {
        return {
          ...(typeof (active.name ?? active.app ?? active.id) === 'string' ? { app: String(active.name ?? active.app ?? active.id).trim() } : {}),
          ...(typeof (active.bundleId ?? active.appId ?? active.id) === 'string' ? { appId: String(active.bundleId ?? active.appId ?? active.id).trim() } : {}),
          ...(typeof (active.windowTitle ?? active.title ?? active.window) === 'string' ? { windowTitle: String(active.windowTitle ?? active.title ?? active.window).trim() } : {}),
        };
      }
    } else if (json && typeof json === 'object') {
      const rec = json as Record<string, unknown>;
      if (typeof (rec.activeApp ?? rec.frontmostApp) === 'string') {
        return {
          app: String(rec.activeApp ?? rec.frontmostApp).trim(),
          ...(typeof (rec.bundleId ?? rec.appId ?? rec.activeAppId) === 'string' ? { appId: String(rec.bundleId ?? rec.appId ?? rec.activeAppId).trim() } : {}),
          ...(typeof (rec.windowTitle ?? rec.activeWindow ?? rec.title) === 'string' ? { windowTitle: String(rec.windowTitle ?? rec.activeWindow ?? rec.title).trim() } : {}),
        };
      }
      if (Array.isArray(rec.apps)) {
        return parseForegroundContextFromListApps(JSON.stringify(rec.apps));
      }
    }
  } catch {
    // plain text fallback below
  }
  const out: ForegroundContext = {};
  const runningCandidates: ForegroundContext[] = [];
  for (const line of trimmed.split(/\r?\n/u).map((l) => l.trim()).filter(Boolean)) {
    const lower = line.toLowerCase();
    for (const prefix of ['active app:', 'active_app:', 'frontmost:', 'active:']) {
      if (lower.startsWith(prefix)) {
        const rest = line.slice(prefix.length).trim();
        if (rest) {
          const stripped = stripTrailingAppStatusTags(rest);
          const parsed = splitAppDisplayAndId(stripped.text);
          if (parsed.app) {
            out.app = parsed.app;
            if (parsed.appId) out.appId = parsed.appId;
          }
        }
      }
    }
    for (const prefix of ['window title:', 'window_title:', 'window:']) {
      if (lower.startsWith(prefix)) {
        const val = line.slice(prefix.length).trim();
        if (val) out.windowTitle = unquoteWindowTitle(val);
      }
    }
    if (!out.app && line.startsWith('* ')) {
      const stripped = stripTrailingAppStatusTags(line.slice(2));
      const parsed = splitAppDisplayAndId(stripped.text);
      if (parsed.app) {
        out.app = parsed.app;
        if (parsed.appId) out.appId = parsed.appId;
      }
    }
    if (!out.app) {
      const stripped = stripTrailingAppStatusTags(line);
      if (stripped.isActiveFlag && stripped.text) {
        const parsed = splitAppDisplayAndId(stripped.text);
        if (parsed.app) {
          out.app = parsed.app;
          if (parsed.appId) out.appId = parsed.appId;
        }
      } else {
        const candidate = extractRunningWindowCandidate(line);
        if (candidate) runningCandidates.push(candidate);
      }
    }
  }
  if (!out.app && runningCandidates.length === 1) {
    return runningCandidates[0]!;
  }
  return out;
}

function parseForegroundContextFromAppState(text: string): ForegroundContext {
  const trimmed = text.trim();
  if (!trimmed) return {};
  try {
    const json = JSON.parse(trimmed) as unknown;
    if (json && typeof json === 'object' && !Array.isArray(json)) {
      const rec = json as Record<string, unknown>;
      return {
        ...(typeof (rec.app ?? rec.appName ?? rec.activeApp ?? rec.name) === 'string' ? { app: String(rec.app ?? rec.appName ?? rec.activeApp ?? rec.name).trim() } : {}),
        ...(typeof (rec.bundleId ?? rec.appId) === 'string' ? { appId: String(rec.bundleId ?? rec.appId).trim() } : {}),
        ...(typeof (rec.windowTitle ?? rec.window_title ?? rec.window ?? rec.title) === 'string' ? { windowTitle: String(rec.windowTitle ?? rec.window_title ?? rec.window ?? rec.title).trim() } : {}),
      };
    }
  } catch {
    // plain text fallback below
  }
  const out: ForegroundContext = {};
  for (const line of trimmed.split(/\r?\n/u).map((l) => l.trim()).filter(Boolean)) {
    const lower = line.toLowerCase();
    for (const prefix of ['active app:', 'app:', 'application:']) {
      if (!out.app && lower.startsWith(prefix)) {
        const val = line.slice(prefix.length).trim();
        if (val) {
          const parsed = splitAppDisplayAndId(val);
          if (parsed.app) out.app = parsed.app;
          if (parsed.appId) out.appId = parsed.appId;
        }
      }
    }
    for (const prefix of ['app=', 'active app=', 'active_app=', 'application=']) {
      if (!out.appId && lower.startsWith(prefix)) {
        const rawVal = line.slice(prefix.length).trim();
        const clean = rawVal.split(' (pid ')[0]?.trim();
        if (clean) out.appId = clean;
      }
    }
    for (const prefix of ['window title:', 'window_title:', 'window:']) {
      if (!out.windowTitle && lower.startsWith(prefix)) {
        const val = line.slice(prefix.length).trim();
        if (val) {
          const lowerVal = val.toLowerCase();
          let extractedTitle: string | undefined;
          for (const marker of ['", app:', '", active app:', '", application:']) {
            const idx = lowerVal.lastIndexOf(marker);
            if (idx >= 0) {
              const titleSlice = val.slice(0, idx).replace(/^"/, '').trim();
              const appSlice = val.slice(idx + marker.length).trim().replace(/\.$/, '').trim();
              if (titleSlice) extractedTitle = titleSlice;
              if (!out.app && appSlice) out.app = appSlice;
              break;
            }
          }
          if (!extractedTitle) {
            for (const marker of [', app:', ', active app:', ', application:']) {
              const idx = lowerVal.lastIndexOf(marker);
              if (idx >= 0) {
                const titleSlice = unquoteWindowTitle(val.slice(0, idx));
                const appSlice = val.slice(idx + marker.length).trim().replace(/\.$/, '').trim();
                if (titleSlice) extractedTitle = titleSlice;
                if (!out.app && appSlice) out.app = appSlice;
                break;
              }
            }
          }
          out.windowTitle = extractedTitle ?? unquoteWindowTitle(val);
        }
      }
    }
  }
  if (!out.app && out.appId) out.app = out.appId;
  return out;
}

function hasStructuredStateKeys(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasStructuredStateKeys);
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  const stateKeys = ['elements', 'nodes', 'tree', 'children', 'apps', 'windows', 'windowTitle', 'window_title', 'activeApp', 'active_app', 'visibleText'];
  if (stateKeys.some((key) => key in obj)) return true;
  return false;
}

function hasUsefulStructuredState(content: ComputerUseContentItem[]): boolean {
  return content.some((item) => {
    if (item.type !== 'text' || typeof item.text !== 'string') return false;
    const trimmed = item.text.trim();
    if (!trimmed) return false;
    try {
      return hasStructuredStateKeys(JSON.parse(trimmed));
    } catch {
      return trimmed.split(/\r?\n/u).some((line) => {
        const l = line.trim();
        return l.startsWith('[') || l.startsWith('App:') || l.startsWith('Active App:') || l.startsWith('Window:') || l.startsWith('Window Title:') || l.includes('AXWindow') || l.includes('AXApplication');
      });
    }
  });
}

function serializeBoundedBatchSummary(opts: {
  ok: boolean;
  stoppedEarly: boolean;
  stopReason: string | null;
  completedSteps: number;
  totalSteps: number;
  failedStepIndex: number | null;
  activeApp?: string | null;
  windowTitle?: string | null;
  evaluateResults?: Array<{ step: number; value: unknown }>;
  retriedSteps?: Array<{ step: number; attempts: number }>;
  totalAttempts?: number;
  maxBytes?: number;
}): { text: string; truncated: boolean } {
  const maxBytes = opts.maxBytes ?? COMPUTER_USE_MAX_TEXT_BYTES;
  let truncated = false;
  let stopReason = opts.stopReason;
  if (stopReason !== null) {
    const cut = truncateUtf8(stopReason, 512);
    truncated ||= cut.truncated;
    stopReason = cut.value;
  }
  let activeApp = opts.activeApp;
  if (typeof activeApp === 'string') {
    const cut = truncateUtf8(activeApp, 256);
    truncated ||= cut.truncated;
    activeApp = cut.value;
  }
  let windowTitle = opts.windowTitle;
  if (typeof windowTitle === 'string') {
    const cut = truncateUtf8(windowTitle, 256);
    truncated ||= cut.truncated;
    windowTitle = cut.value;
  }
  const build = (evals?: Array<{ step: number; value: unknown }>, evalTrunc = false, includeRetries = true): string => JSON.stringify({
    ok: opts.ok,
    stoppedEarly: opts.stoppedEarly,
    stopReason,
    completedSteps: opts.completedSteps,
    totalSteps: opts.totalSteps,
    failedStepIndex: opts.failedStepIndex,
    ...(opts.activeApp !== undefined ? { activeApp: activeApp ?? null } : {}),
    ...(opts.windowTitle !== undefined ? { windowTitle: windowTitle ?? null } : {}),
    ...(includeRetries && opts.retriedSteps && opts.retriedSteps.length > 0
      ? { retriedSteps: opts.retriedSteps, totalAttempts: opts.totalAttempts }
      : {}),
    ...(evals !== undefined ? { evaluateResults: evals } : {}),
    ...(evalTrunc ? { evaluateResultsTruncated: true } : {}),
  });

  if (opts.evaluateResults !== undefined) {
    const full = build(opts.evaluateResults, false);
    if (utf8Bytes(full) <= maxBytes) return { text: full, truncated };
    truncated = true;
    const skeleton = build([], true);
    let remainingBudget = Math.max(0, maxBytes - utf8Bytes(skeleton) - 64);
    const bounded: Array<{ step: number; value: unknown }> = [];
    for (const entry of opts.evaluateResults) {
      const encoded = JSON.stringify(entry) ?? 'null';
      const bytes = utf8Bytes(encoded);
      if (bytes + 2 <= remainingBudget) {
        remainingBudget -= bytes + 1;
        bounded.push(entry);
        continue;
      }
      if (remainingBudget > 80) {
        const rawText = typeof entry.value === 'string' ? entry.value : (JSON.stringify(entry.value) ?? 'null');
        const cut = truncateUtf8(rawText, remainingBudget - 64);
        const compact = { step: entry.step, value: cut.value, truncated: true };
        const compactStr = JSON.stringify(compact);
        if (utf8Bytes(compactStr) + 2 <= remainingBudget) bounded.push(compact);
      }
      break;
    }
    const candidate = build(bounded, true);
    if (utf8Bytes(candidate) <= maxBytes) return { text: candidate, truncated: true };
    const fallback = build([], true);
    if (utf8Bytes(fallback) <= maxBytes) return { text: fallback, truncated: true };
  }

  const base = build(undefined, false);
  if (utf8Bytes(base) <= maxBytes) return { text: base, truncated };
  stopReason = stopReason !== null ? truncateUtf8(stopReason, 64).value : null;
  activeApp = typeof activeApp === 'string' ? truncateUtf8(activeApp, 64).value : activeApp;
  windowTitle = typeof windowTitle === 'string' ? truncateUtf8(windowTitle, 64).value : windowTitle;
  const compact = build(undefined, false);
  if (utf8Bytes(compact) <= maxBytes) return { text: compact, truncated: true };
  return { text: build(undefined, false, false), truncated: true };
}

async function runActionBatchTool(
  request: ComputerUseRequest,
  argsObject: Record<string, unknown>,
  timeoutMs: number,
  started: number,
  signal?: AbortSignal,
  uiTreeBlocklist: readonly string[] = DEFAULT_UI_TREE_BLOCKLIST_APPS,
): Promise<ComputerUseResult> {
  const deadlineMs = started + timeoutMs;
  const owner = request.resourceOwner ?? sessionResourceOwnerFromEnv();
  const steps = Array.isArray(argsObject.steps) ? argsObject.steps as Record<string, unknown>[] : [];
  const stopOnWindowChange = argsObject.stopOnWindowChange === true;
  const expectedApp = optionalStringArg(argsObject, 'expectedApp');
  const expectedWindowTitle = optionalStringArg(argsObject, 'expectedWindowTitle');
  const explicitTargetApp = optionalStringArg(argsObject, 'app');
  const batchApp = explicitTargetApp ?? expectedApp;
  const returnStateAfter = typeof argsObject.returnStateAfter === 'string' ? argsObject.returnStateAfter : 'app_state';
  const retryDelayRange = resolveComputerUseBatchRetryDelayRange(argsObject.retryDelayMs);
  const needGuard = stopOnWindowChange || Boolean(expectedApp) || Boolean(expectedWindowTitle);
  const needWindowTitle = stopOnWindowChange || Boolean(expectedWindowTitle);

  let baseline: ForegroundContext | null = null;
  let latestCtx: ForegroundContext = {};
  const retriedSteps: Array<{ step: number; attempts: number }> = [];
  let totalAttempts = 0;
  let completedSteps = 0;
  let stoppedEarly = false;
  let stopReason: string | null = null;
  let failedStepIndex: number | null = null;
  let timedOut = false;
  let transportBroken = false;

  const probeForeground = async (): Promise<ForegroundContext> => {
    throwIfSignalAborted(signal);
    const rem = deadlineMs - Date.now();
    if (rem <= 0) throw new Error(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED);
    let ctx: ForegroundContext | null = null;
    if (process.platform === 'darwin'
      && !process.env.IMCODES_COMPUTER_USE_EXE?.trim()
      && !process.env.IMCODES_COMPUTER_USE_HELPER_DIR?.trim()) {
      const candidateBin = mcpClientBinary || await resolveOpenComputerUseBinary().catch(() => '');
      if (shouldUseMacosLsappinfoForegroundProbeForTest({ platform: process.platform, binary: candidateBin, env: process.env })) {
        try {
          ctx = await probeMacosLsappinfoForegroundForTest({ deadlineMs, signal });
        } catch (probeErr) {
          throwIfSignalAborted(signal);
          const msg = probeErr instanceof Error ? probeErr.message : String(probeErr);
          if (msg === TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED || deadlineMs - Date.now() <= 0) {
            throw new Error(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED);
          }
          ctx = null;
        }
      }
    }
    if (process.platform === 'win32'
      && !process.env.IMCODES_COMPUTER_USE_EXE?.trim()
      && !process.env.IMCODES_COMPUTER_USE_HELPER_DIR?.trim()) {
      try {
        fastPointerClient ??= new FastWindowsPointerClient();
        ctx = await fastPointerClient.queryForeground(deadlineMs, signal);
      } catch (probeErr) {
        throwIfSignalAborted(signal);
        const msg = probeErr instanceof Error ? probeErr.message : String(probeErr);
        if (msg === TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED || deadlineMs - Date.now() <= 0) {
          throw new Error(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED);
        }
        ctx = null;
      }
    }
    if (!ctx) {
      throwIfSignalAborted(signal);
      const remList = deadlineMs - Date.now();
      if (remList <= 0) throw new Error(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED);
      const listRaw = await callOpenComputerUseMcpTool('list_apps', {}, remList, owner, { deadlineMs, signal });
      if (listRaw && typeof listRaw === 'object' && !Array.isArray(listRaw) && (listRaw as { isError?: unknown }).isError) {
        const detail = extractMcpTextItems(listRaw).trim().slice(0, 120) || 'list_apps_failed';
        throw new Error(`foreground_probe_failed:${detail}`);
      }
      ctx = parseForegroundContextFromListApps(extractMcpTextItems(listRaw));
    }
    // Never substitute target/expected app if foreground probe did not verify an active foreground app.
    const needTitleFallback = expectedWindowTitle
      ? (needWindowTitle && !ctx.windowTitle)
      : (needWindowTitle && !ctx.windowTitle && ctx.windowId === undefined);
    if (needTitleFallback && ctx.app && !matchBlockedUiTreeApp([ctx.app, ctx.appId], uiTreeBlocklist)) {
      throwIfSignalAborted(signal);
      const remState = deadlineMs - Date.now();
      if (remState <= 0) throw new Error(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED);
      const stateRaw = await callOpenComputerUseMcpTool(
        'get_app_state',
        { app: ctx.app, text_limit: 200, max_tree_nodes: 5, max_tree_depth: 2 },
        remState,
        owner,
        { deadlineMs, signal },
      );
      if (stateRaw && typeof stateRaw === 'object' && !Array.isArray(stateRaw) && !(stateRaw as { isError?: unknown }).isError) {
        const stateCtx = parseForegroundContextFromAppState(extractMcpTextItems(stateRaw));
        if (foregroundIdentitiesConflict(ctx, stateCtx)) {
          throw new Error(`foreground_probe_conflict:list=${ctx.app},state=${stateCtx.app ?? stateCtx.appId ?? 'unknown'}`);
        }
        if (!ctx.appId && stateCtx.appId) ctx.appId = stateCtx.appId;
        if (!ctx.windowTitle && stateCtx.windowTitle) ctx.windowTitle = stateCtx.windowTitle;
      }
    }
    return ctx;
  };

  const checkGuard = (current: ForegroundContext, stepTargetApp?: string): string | null => {
    const curApp = current.app?.trim();
    if (!curApp) return 'foreground_identity_unavailable:missing_app';
    if (stopOnWindowChange) {
      const curTitle = current.windowTitle?.trim();
      const curWid = current.windowId;
      if (!curTitle && curWid === undefined) return 'foreground_identity_unavailable:missing_window_title';
      if (baseline) {
        if (baseline.app && curApp.toLowerCase() !== baseline.app.toLowerCase()) {
          return `window_changed:app:expected=${baseline.app},actual=${curApp}`;
        }
        if (baseline.windowId !== undefined && curWid !== undefined && curWid !== baseline.windowId) {
          return `window_changed:window_id:expected=${baseline.windowId},actual=${curWid}`;
        }
        if (baseline.windowTitle && curTitle) {
          if (curTitle !== baseline.windowTitle.trim()) {
            return `window_changed:title:expected=${baseline.windowTitle},actual=${curTitle}`;
          }
        } else if (baseline.windowId === undefined && !curTitle) {
          return 'foreground_identity_unavailable:missing_window_title';
        }
      }
    }
    if (expectedApp && !foregroundMatchesAppName(current, expectedApp)) {
      return `unexpected_app:expected=${expectedApp},actual=${curApp}`;
    }
    if (stepTargetApp && !foregroundMatchesAppName(current, stepTargetApp)) {
      return `unexpected_app:target=${stepTargetApp},actual=${curApp}`;
    }
    if (expectedWindowTitle && !current.windowTitle?.toLowerCase().includes(expectedWindowTitle.toLowerCase())) {
      return `unexpected_window_title:expected=${expectedWindowTitle},actual=${current.windowTitle ?? 'unknown'}`;
    }
    return null;
  };

  for (let idx = 0; idx < steps.length; idx += 1) {
    if (signal?.aborted) {
      stoppedEarly = true;
      stopReason = `step_failed:${idx}:aborted`;
      failedStepIndex = idx;
      break;
    }
    const remMs = deadlineMs - Date.now();
    if (remMs <= 0) {
      stoppedEarly = true;
      timedOut = true;
      stopReason = TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED;
      failedStepIndex = idx;
      break;
    }
    const step = steps[idx]!;
    const stepTool = String(step.tool ?? '');
    const prevStepTool = idx > 0 ? String(steps[idx - 1]?.tool ?? '') : undefined;
    const stepDelayRange = resolveComputerUseBatchStepDelayRange({
      stepIndex: idx,
      stepTool,
      prevStepTool,
      stepDelayBeforeMs: step.delayBeforeMs,
      topLevelStepDelayMs: argsObject.stepDelayMs,
    });
    const stepDelayMs = sampleComputerUseStepDelayMs(stepDelayRange);
    if (stepDelayMs > 0) {
      const waitStatus = await waitBatchStepDelay(stepDelayMs, deadlineMs, signal);
      if (waitStatus === 'aborted') {
        stoppedEarly = true;
        stopReason = `step_failed:${idx}:aborted`;
        failedStepIndex = idx;
        break;
      }
      if (waitStatus === 'deadline') {
        stoppedEarly = true;
        timedOut = true;
        stopReason = TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED;
        failedStepIndex = idx;
        break;
      }
    }
    const rawStepArgs = (step.arguments && typeof step.arguments === 'object' && !Array.isArray(step.arguments)
      ? step.arguments
      : {}) as Record<string, unknown>;
    const stepTargetApp = optionalStringArg(rawStepArgs, 'app') ?? explicitTargetApp;
    let freshStepCtx: ForegroundContext | null = null;

    if (needGuard) {
      try {
        const current = await probeForeground();
        latestCtx = current;
        freshStepCtx = current;
        const guardErr = checkGuard(current, stepTargetApp);
        if (guardErr) {
          stoppedEarly = true;
          stopReason = guardErr;
          failedStepIndex = idx;
          break;
        }
        baseline ??= current;
      } catch (probeErr) {
        const msg = probeErr instanceof Error ? probeErr.message : String(probeErr);
        if (!msg.startsWith('foreground_probe_') && msg !== 'aborted') transportBroken = true;
        stoppedEarly = true;
        if (/timeout|deadline/i.test(msg) || deadlineMs - Date.now() <= 0) timedOut = true;
        stopReason = `step_failed:${idx}:${msg}`;
        failedStepIndex = idx;
        break;
      }
    }

    if (stepTool === 'sleep') {
      totalAttempts += 1;
      const ms = Number(rawStepArgs.ms ?? step.ms);
      const remSleep = deadlineMs - Date.now();
      try {
        if (remSleep < ms) {
          if (remSleep > 0) await sleepCancellable(remSleep, signal);
          stoppedEarly = true;
          timedOut = true;
          stopReason = TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED;
          failedStepIndex = idx;
          break;
        }
        await sleepCancellable(ms, signal);
        completedSteps += 1;
        continue;
      } catch (sleepErr) {
        stoppedEarly = true;
        stopReason = `step_failed:${idx}:${sleepErr instanceof Error ? sleepErr.message : String(sleepErr)}`;
        failedStepIndex = idx;
        break;
      }
    }

    const explicitStepApp = optionalStringArg(rawStepArgs, 'app');
    let resolvedStepApp = explicitStepApp ?? freshStepCtx?.app ?? batchApp;
    if (stepTool === COMPUTER_USE_ACCESSIBILITY_TREE_TOOL || stepTool === 'get_app_state') {
      const scanTargetCandidates = explicitStepApp
        ? [explicitStepApp]
        : freshStepCtx?.app
          ? [freshStepCtx.app, freshStepCtx.appId]
          : batchApp
            ? [batchApp]
            : [];
      const blocked = scanTargetCandidates.length > 0
        ? matchBlockedUiTreeApp(scanTargetCandidates, uiTreeBlocklist)
        : await (async () => {
          const probed = await probeForegroundAppForBlocklist(deadlineMs, signal);
          if (!resolvedStepApp && probed[0]) {
            resolvedStepApp = probed[0];
          }
          return matchBlockedUiTreeApp(probed, uiTreeBlocklist);
        })();
      if (blocked) {
        stoppedEarly = true;
        stopReason = formatUiTreeAppBlockedError(blocked);
        failedStepIndex = idx;
        break;
      }
    }

    const stepArgs = {
      ...rawStepArgs,
      ...(!explicitStepApp && (resolvedStepApp ?? latestCtx.app) ? { app: resolvedStepApp ?? latestCtx.app } : {}),
    };
    const explicitRetries = resolveComputerUseBatchExplicitRetries({
      stepRetries: step.retries,
      topLevelStepRetries: argsObject.stepRetries,
    });
    const minStepMarginMs = computerUseBatchMinRetryStepMarginMs(stepTool, stepArgs);
    let stepAttempts = 0;
    let stepSucceeded = false;
    while (true) {
      stepAttempts += 1;
      totalAttempts += 1;
      let errMsg: string | null = null;
      let errCode: string | undefined;
      let needsAppStateRefresh = false;
      let markTransportBrokenOnGiveUp = false;
      try {
        throwIfSignalAborted(signal);
        const stepRem = deadlineMs - Date.now();
        if (stepRem <= 0) throw new Error(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED);
        if (stepTool === 'type_text') {
          let kbOk = false;
          try {
            kbOk = await tryDirectKeyboardTypeText(stepArgs, deadlineMs, signal);
          } catch (kbErr) {
            if (kbErr instanceof DirectInputFailure && (kbErr.opts.partialOrUncertain || kbErr.opts.aborted || kbErr.opts.timedOut)) {
              if (kbErr.opts.aborted) throw new Error('aborted');
              if (kbErr.opts.timedOut && !kbErr.opts.partialOrUncertain) throw new Error(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED);
              errCode = kbErr.code;
              throw new Error(kbErr.code);
            }
            if (signal?.aborted || (kbErr instanceof Error && /abort|timeout|deadline|partial/i.test(kbErr.message)) || deadlineMs - Date.now() <= 0) {
              throw kbErr;
            }
          }
          if (kbOk) {
            stepSucceeded = true;
            completedSteps += 1;
            break;
          }
        } else if (stepTool === 'click') {
          let clickOk = false;
          try {
            clickOk = await tryDirectCoordinateClick(stepArgs, deadlineMs, signal);
          } catch (clickErr) {
            if (clickErr instanceof DirectInputFailure && (clickErr.opts.partialOrUncertain || clickErr.opts.aborted || clickErr.opts.timedOut)) {
              if (clickErr.opts.aborted) throw new Error('aborted');
              if (clickErr.opts.timedOut && !clickErr.opts.partialOrUncertain) throw new Error(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED);
              errCode = clickErr.code;
              throw new Error(clickErr.code);
            }
            if (signal?.aborted || (clickErr instanceof Error && /abort|timeout|deadline|partial/i.test(clickErr.message)) || deadlineMs - Date.now() <= 0) {
              throw clickErr;
            }
          }
          if (clickOk) {
            stepSucceeded = true;
            completedSteps += 1;
            break;
          }
        }
        const stepRemMcp = deadlineMs - Date.now();
        if (stepRemMcp <= 0) throw new Error(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED);
        const parsed = await callOpenComputerUseMcpTool(
          helperToolName(stepTool),
          forwardedComputerUseArgs(stepTool, stepArgs),
          stepRemMcp,
          owner,
          { deadlineMs, skipNoAppStateRetry: true, signal, uiTreeBlocklist },
        );
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && (parsed as { isError?: unknown }).isError) {
          errMsg = extractMcpTextItems(parsed).trim().slice(0, 160) || 'step_failed';
          if (isActionTool(stepTool) && typeof stepArgs.app === 'string' && stepArgs.app.trim() && isNoAppStateError(parsed)) {
            errCode = 'no_app_state';
            needsAppStateRefresh = true;
          }
        }
      } catch (stepErr) {
        errMsg = stepErr instanceof Error ? stepErr.message : String(stepErr);
        if (!errMsg.startsWith('window_changed') && !errMsg.startsWith('unexpected_') && !errMsg.startsWith('foreground_') && errMsg !== 'aborted') {
          markTransportBrokenOnGiveUp = true;
        }
      }

      if (errMsg === null) {
        stepSucceeded = true;
        completedSteps += 1;
        break;
      }

      const maxRetries = resolveComputerUseBatchStepMaxRetries({
        stepTool,
        explicitRetries,
        error: errMsg,
        errorCode: errCode,
      });
      if (!signal?.aborted && stepAttempts <= maxRetries) {
        const retryDelayMs = sampleComputerUseStepDelayMs(retryDelayRange);
        const remBeforeRetry = deadlineMs - Date.now();
        if (remBeforeRetry > retryDelayMs + minStepMarginMs) {
          if (retryDelayMs > 0) {
            const waitStatus = await waitBatchStepDelay(retryDelayMs, deadlineMs, signal);
            if (waitStatus === 'aborted') {
              stoppedEarly = true;
              stopReason = `step_failed:${idx}:aborted`;
              failedStepIndex = idx;
              break;
            }
            if (waitStatus === 'deadline') {
              stoppedEarly = true;
              timedOut = true;
              stopReason = TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED;
              failedStepIndex = idx;
              break;
            }
          }
          if (needsAppStateRefresh) {
            const refreshTarget = await resolveUiTreeScanTarget(
              [optionalStringArg(stepArgs, 'app'), latestCtx.app, latestCtx.appId],
              uiTreeBlocklist,
              deadlineMs,
              signal,
            );
            if (refreshTarget.blocked) {
              stoppedEarly = true;
              stopReason = formatUiTreeAppBlockedError(refreshTarget.blocked);
              failedStepIndex = idx;
              break;
            }
            const refreshApp = refreshTarget.resolvedApp ?? stepArgs.app;
            try {
              throwIfSignalAborted(signal);
              const remState = deadlineMs - Date.now();
              if (remState <= 0) throw new Error(TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED);
              const stateRefresh = await callOpenComputerUseMcpTool(
                'get_app_state',
                { ...(refreshApp ? { app: refreshApp } : {}), text_limit: 1_000, max_tree_nodes: 1_500, max_tree_depth: 80 },
                remState,
                owner,
                { deadlineMs, signal },
              );
              if (stateRefresh && typeof stateRefresh === 'object' && !Array.isArray(stateRefresh) && (stateRefresh as { isError?: unknown }).isError) {
                const stateDetail = extractMcpTextItems(stateRefresh).trim().slice(0, 160) || 'get_app_state_failed';
                stoppedEarly = true;
                stopReason = `step_failed:${idx}:${stateDetail}`;
                failedStepIndex = idx;
                break;
              }
            } catch (refreshErr) {
              const refreshMsg = refreshErr instanceof Error ? refreshErr.message : String(refreshErr);
              if (!refreshMsg.startsWith('window_changed') && !refreshMsg.startsWith('unexpected_') && !refreshMsg.startsWith('foreground_') && refreshMsg !== 'aborted') {
                transportBroken = true;
              }
              stoppedEarly = true;
              if (refreshMsg === TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED || deadlineMs - Date.now() <= 0) timedOut = true;
              stopReason = `step_failed:${idx}:${refreshMsg}`;
              failedStepIndex = idx;
              break;
            }
          }
          if (needGuard) {
            try {
              const recheck = await probeForeground();
              latestCtx = recheck;
              const guardErr = checkGuard(recheck, stepTargetApp);
              if (guardErr) {
                stoppedEarly = true;
                stopReason = guardErr;
                failedStepIndex = idx;
                break;
              }
            } catch (probeErr) {
              const probeMsg = probeErr instanceof Error ? probeErr.message : String(probeErr);
              if (!probeMsg.startsWith('foreground_probe_') && probeMsg !== 'aborted') transportBroken = true;
              stoppedEarly = true;
              if (probeMsg === TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED || deadlineMs - Date.now() <= 0) timedOut = true;
              stopReason = `step_failed:${idx}:${probeMsg}`;
              failedStepIndex = idx;
              break;
            }
          }
          if (signal?.aborted) {
            stoppedEarly = true;
            stopReason = `step_failed:${idx}:aborted`;
            failedStepIndex = idx;
            break;
          }
          if (deadlineMs - Date.now() <= minStepMarginMs) {
            stoppedEarly = true;
            timedOut = true;
            stopReason = TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED;
            failedStepIndex = idx;
            break;
          }
          continue;
        }
      }

      if (markTransportBrokenOnGiveUp) transportBroken = true;
      stoppedEarly = true;
      if (errMsg === TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED
        || errMsg === 'browser_timeout'
        || deadlineMs - Date.now() <= 0) {
        timedOut = true;
      }
      stopReason = `step_failed:${idx}:${errMsg}`;
      failedStepIndex = idx;
      break;
    }
    if (stepAttempts > 1) {
      retriedSteps.push({ step: idx, attempts: stepAttempts });
    }
    if (!stepSucceeded) break;
  }

  let postStateContent: ComputerUseContentItem[] = [];
  let postStateTruncated = false;
  const remAfter = deadlineMs - Date.now();
  if (returnStateAfter !== 'none' && !transportBroken && !timedOut && !signal?.aborted && remAfter > 100) {
    try {
      const prePostBlocked = matchBlockedUiTreeApp(
        [latestCtx.app, latestCtx.appId, batchApp],
        uiTreeBlocklist,
      );
      if (prePostBlocked) {
        postStateContent = [{ type: 'text', text: formatUiTreeAppBlockedMessage(prePostBlocked) }];
      } else {
        if ((!stoppedEarly || !latestCtx.app) && deadlineMs - Date.now() > 150) {
          try {
            const listRaw = await callOpenComputerUseMcpTool('list_apps', {}, deadlineMs - Date.now(), owner, { deadlineMs, signal });
            if (listRaw && typeof listRaw === 'object' && !Array.isArray(listRaw) && !(listRaw as { isError?: unknown }).isError) {
              const postCtx = parseForegroundContextFromListApps(extractMcpTextItems(listRaw));
              if (postCtx.app) latestCtx.app = postCtx.app;
              if (postCtx.appId) latestCtx.appId = postCtx.appId;
              if (postCtx.windowTitle) latestCtx.windowTitle = postCtx.windowTitle;
            }
          } catch (err) {
            if (signal?.aborted || (err instanceof Error && err.message === 'aborted')) throw err;
            // Best-effort post-batch foreground probe.
          }
        }
        const postTarget = await resolveUiTreeScanTarget(
          [latestCtx.app, latestCtx.appId, batchApp],
          uiTreeBlocklist,
          deadlineMs,
          signal,
        );
        const remFetch = deadlineMs - Date.now();
        if (postTarget.blocked) {
          postStateContent = [{ type: 'text', text: formatUiTreeAppBlockedMessage(postTarget.blocked) }];
        } else if (remFetch > 100 && !signal?.aborted) {
          const boundPostApp = postTarget.resolvedApp ?? latestCtx.app ?? batchApp;
          const stateRaw = await callOpenComputerUseMcpTool(
            'get_app_state',
            forwardedComputerUseArgs('get_app_state', {
              ...(boundPostApp ? { app: boundPostApp } : {}),
              ...(argsObject.maxNodes !== undefined ? { maxNodes: argsObject.maxNodes } : {}),
              ...(argsObject.maxDepth !== undefined ? { maxDepth: argsObject.maxDepth } : {}),
            }),
            remFetch,
            owner,
            { deadlineMs, signal },
          );
          const stateText = extractMcpTextItems(stateRaw);
          const parsedPost = parseForegroundContextFromAppState(stateText);
          if (parsedPost.app) latestCtx.app = parsedPost.app;
          if (parsedPost.windowTitle) latestCtx.windowTitle = parsedPost.windowTitle;
          const normalizedState = await normalizeOpenComputerUseParsedResult('get_app_state', {
            ...argsObject,
            includeState: true,
            ...(returnStateAfter === 'snapshot' ? { includeImage: true } : {}),
          }, stateRaw, { deadlineMs, signal });
          if (!normalizedState.isError) {
            postStateTruncated = normalizedState.truncated;
            postStateContent = normalizedState.content;
          }
        }
      }
    } catch {
      // Keep batch summary even if trailing state fetch fails.
    }
  }

  const summary = serializeBoundedBatchSummary({
    ok: !stoppedEarly,
    stoppedEarly,
    stopReason,
    completedSteps,
    totalSteps: steps.length,
    failedStepIndex,
    activeApp: latestCtx.app ?? null,
    windowTitle: latestCtx.windowTitle ?? null,
    ...(retriedSteps.length > 0 ? { retriedSteps, totalAttempts } : {}),
  });
  if (transportBroken) {
    await mcpClient?.close().catch(() => {});
    mcpClient = null;
  }
  const normalizedErr = stoppedEarly
    ? normalizeError(stopReason ?? 'action_batch_stopped_early', request.tool)
    : null;
  const content: ComputerUseContentItem[] = [{ type: 'text', text: summary.text }, ...postStateContent];
  const truncated = summary.truncated || postStateTruncated || Boolean(normalizedErr?.truncated);

  return {
    correlationId: request.correlationId,
    ok: !stoppedEarly,
    tool: request.tool,
    content,
    durationMs: Date.now() - started,
    ...(truncated ? { truncated: true } : {}),
    ...(stoppedEarly ? { error: normalizedErr!.error, timedOut } : {}),
  };
}

type DecodedScreenPixels = {
  width: number;
  height: number;
  channels: number;
  data: Buffer;
};

type ScreenFrameSample =
  | { kind: 'raw'; hash: string }
  | { kind: 'grid'; hash: string; sampleWidth: number; sampleHeight: number; samples: Uint8Array };

function sha256Hex(buf: Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex');
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng8Bit(bytes: Buffer): DecodedScreenPixels | null {
  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(PNG_SIG)) return null;
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = 0;
  let sawIhdr = false;
  const idatChunks: Buffer[] = [];
  while (offset + 8 <= bytes.length) {
    const len = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > bytes.length) return null;
    if (type === 'IHDR') {
      if (len < 13) return null;
      width = bytes.readUInt32BE(dataStart);
      height = bytes.readUInt32BE(dataStart + 4);
      bitDepth = bytes[dataStart + 8];
      colorType = bytes[dataStart + 9];
      interlace = bytes[dataStart + 12];
      sawIhdr = true;
    } else if (type === 'IDAT') {
      idatChunks.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }
  if (!sawIhdr || width <= 0 || height <= 0 || bitDepth !== 8 || interlace !== 0) return null;
  let srcChannels: number;
  switch (colorType) {
    case 0: srcChannels = 1; break; // grayscale
    case 2: srcChannels = 3; break; // RGB
    case 4: srcChannels = 2; break; // grayscale + alpha
    case 6: srcChannels = 4; break; // RGBA
    default: return null;
  }
  if (idatChunks.length === 0) return null;
  const stride = width * srcChannels;
  let inflated: Buffer;
  try {
    inflated = inflateSync(Buffer.concat(idatChunks));
  } catch {
    return null;
  }
  if (inflated.length < height * (stride + 1)) return null;
  const raw = Buffer.allocUnsafe(height * stride);
  let inOff = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = inflated[inOff];
    inOff += 1;
    const rowStart = y * stride;
    const prevStart = (y - 1) * stride;
    for (let x = 0; x < stride; x += 1) {
      const val = inflated[inOff + x];
      const left = x >= srcChannels ? raw[rowStart + x - srcChannels] : 0;
      const up = y > 0 ? raw[prevStart + x] : 0;
      const upLeft = (y > 0 && x >= srcChannels) ? raw[prevStart + x - srcChannels] : 0;
      let decoded: number;
      switch (filter) {
        case 0: decoded = val; break;
        case 1: decoded = (val + left) & 0xff; break;
        case 2: decoded = (val + up) & 0xff; break;
        case 3: decoded = (val + ((left + up) >> 1)) & 0xff; break;
        case 4: decoded = (val + paethPredictor(left, up, upLeft)) & 0xff; break;
        default: return null;
      }
      raw[rowStart + x] = decoded;
    }
    inOff += stride;
  }
  if (srcChannels === 3 || srcChannels === 4) {
    return { width, height, channels: srcChannels, data: raw };
  }
  // Expand grayscale / gray+alpha to RGB for uniform sampling.
  const rgb = Buffer.allocUnsafe(width * height * 3);
  for (let i = 0; i < width * height; i += 1) {
    const g = raw[i * srcChannels];
    rgb[i * 3] = g;
    rgb[i * 3 + 1] = g;
    rgb[i * 3 + 2] = g;
  }
  return { width, height, channels: 3, data: rgb };
}

async function decodeScreenFramePixels(bytes: Buffer): Promise<DecodedScreenPixels | null> {
  const png = decodePng8Bit(bytes);
  if (png) return png;
  try {
    const sharpMod = await import('sharp');
    const sharpFn = (sharpMod.default ?? sharpMod) as unknown as (input: Buffer) => {
      raw: () => { toBuffer: (opts: { resolveWithObject: true }) => Promise<{ data: Buffer; info: { width: number; height: number; channels: number } }> };
    };
    const { data, info } = await sharpFn(bytes).raw().toBuffer({ resolveWithObject: true });
    if (info.width > 0 && info.height > 0 && info.channels >= 1) {
      return { width: info.width, height: info.height, channels: info.channels, data };
    }
  } catch {
    // Fall through and let caller fail closed with unsupported_image_format_for_diff.
  }
  return null;
}

async function sampleScreenFrame(
  bytes: Buffer,
  region: ComputerUseScreenRegion | null,
  threshold: number,
): Promise<{ ok: true; sample: ScreenFrameSample } | { ok: false; error: string }> {
  if (region === null && threshold === 0) {
    return { ok: true, sample: { kind: 'raw', hash: sha256Hex(bytes) } };
  }
  const pixels = await decodeScreenFramePixels(bytes);
  if (!pixels) {
    return { ok: false, error: 'unsupported_image_format_for_diff' };
  }
  const { width, height, channels, data } = pixels;
  let rx = 0;
  let ry = 0;
  let rw = width;
  let rh = height;
  if (region !== null) {
    if (region.x >= width || region.y >= height || region.x + region.width > width || region.y + region.height > height) {
      return { ok: false, error: 'region_out_of_bounds' };
    }
    rx = region.x;
    ry = region.y;
    rw = region.width;
    rh = region.height;
  }
  const stepX = Math.max(1, Math.ceil(rw / COMPUTER_USE_WAIT_SCREEN_MAX_GRID_SAMPLES));
  const stepY = Math.max(1, Math.ceil(rh / COMPUTER_USE_WAIT_SCREEN_MAX_GRID_SAMPLES));
  const cols = Math.ceil(rw / stepX);
  const rows = Math.ceil(rh / stepY);
  const samples = new Uint8Array(cols * rows * 3);
  let out = 0;
  for (let y = ry; y < ry + rh; y += stepY) {
    const rowOff = y * width * channels;
    for (let x = rx; x < rx + rw; x += stepX) {
      const px = rowOff + x * channels;
      if (channels >= 3) {
        samples[out] = data[px];
        samples[out + 1] = data[px + 1];
        samples[out + 2] = data[px + 2];
      } else {
        const g = data[px];
        samples[out] = g;
        samples[out + 1] = g;
        samples[out + 2] = g;
      }
      out += 3;
    }
  }
  return {
    ok: true,
    sample: { kind: 'grid', hash: sha256Hex(samples), sampleWidth: rw, sampleHeight: rh, samples },
  };
}

function diffScreenSamples(
  baseline: ScreenFrameSample,
  current: ScreenFrameSample,
  threshold: number,
): { changed: boolean; diffRatio: number } {
  if (baseline.kind === 'raw' || current.kind === 'raw') {
    const same = baseline.hash === current.hash;
    return { changed: !same, diffRatio: same ? 0 : 1 };
  }
  if (baseline.sampleWidth !== current.sampleWidth
    || baseline.sampleHeight !== current.sampleHeight
    || baseline.samples.length !== current.samples.length) {
    return { changed: true, diffRatio: 1 };
  }
  const total = Math.floor(baseline.samples.length / 3);
  if (total === 0) return { changed: false, diffRatio: 0 };
  const channelDelta = threshold === 0 ? 0 : COMPUTER_USE_WAIT_SCREEN_CHANNEL_DELTA_THRESHOLD;
  let changedSamples = 0;
  for (let i = 0; i < baseline.samples.length; i += 3) {
    const dr = Math.abs(baseline.samples[i] - current.samples[i]);
    const dg = Math.abs(baseline.samples[i + 1] - current.samples[i + 1]);
    const db = Math.abs(baseline.samples[i + 2] - current.samples[i + 2]);
    if (Math.max(dr, dg, db) > channelDelta) {
      changedSamples += 1;
    }
  }
  const diffRatio = changedSamples / total;
  const changed = threshold === 0 ? diffRatio > 0 : diffRatio >= threshold;
  return { changed, diffRatio };
}

function buildWaitScreenshotArgs(argsObject: Record<string, unknown>): Record<string, unknown> {
  // Internal capture always requests includeImage so normalizeContent retains bytes for diffing;
  // runWaitForScreenChangeTool omits the image from its own return value unless the caller opted in.
  const captureArgs: Record<string, unknown> = { includeImage: true };
  for (const key of ['imageFormat', 'imageQuality', 'imageMaxWidth', 'display', 'screen']) {
    if (argsObject[key] !== undefined) captureArgs[key] = argsObject[key];
  }
  return captureArgs;
}

async function runWaitForScreenChangeTool(
  request: ComputerUseRequest,
  argsObject: Record<string, unknown>,
  timeoutMs: number,
  started: number,
  signal?: AbortSignal,
): Promise<ComputerUseResult> {
  const waitTimeoutMs = typeof argsObject.timeoutMs === 'number'
    ? argsObject.timeoutMs
    : COMPUTER_USE_WAIT_SCREEN_TIMEOUT_DEFAULT_MS;
  const pollIntervalMs = typeof argsObject.pollIntervalMs === 'number'
    ? argsObject.pollIntervalMs
    : COMPUTER_USE_WAIT_SCREEN_POLL_DEFAULT_MS;
  const thresholdRaw = argsObject.threshold !== undefined
    ? argsObject.threshold
    : argsObject.changeThreshold;
  const threshold = typeof thresholdRaw === 'number'
    ? thresholdRaw
    : COMPUTER_USE_WAIT_SCREEN_THRESHOLD_DEFAULT;
  const includeImage = argsObject.includeImage === true;
  const region = argsObject.region !== undefined ? parseComputerUseScreenRegion(argsObject.region) : null;
  if (argsObject.region !== undefined && !region) {
    return {
      correlationId: request.correlationId,
      ok: false,
      tool: request.tool,
      content: [],
      durationMs: Date.now() - started,
      error: 'invalid_region',
    };
  }
  const requestDeadlineMs = started + timeoutMs;
  const waitDeadlineMs = Math.min(requestDeadlineMs, started + waitTimeoutMs);
  const captureArgs = buildWaitScreenshotArgs(argsObject);

  const captureOnce = async (): Promise<
    | { ok: true; bytes: Buffer; imageItem: ComputerUseContentItem }
    | { ok: false; kind: 'deadline' }
    | { ok: false; kind: 'cancelled' | 'error'; result: ComputerUseResult }
  > => {
    if (signal?.aborted) {
      const normalized = normalizeError('aborted', request.tool);
      return {
        ok: false,
        kind: 'cancelled',
        result: {
          correlationId: request.correlationId,
          ok: false,
          tool: request.tool,
          content: [],
          durationMs: Date.now() - started,
          error: normalized.error,
          ...(normalized.truncated ? { truncated: true } : {}),
        },
      };
    }
    const remMs = waitDeadlineMs - Date.now();
    if (remMs <= 0) {
      return { ok: false, kind: 'deadline' };
    }
    const capController = new AbortController();
    let deadlineFired = false;
    const onParentAbort = () => capController.abort();
    signal?.addEventListener('abort', onParentAbort, { once: true });
    const deadlineTimer = setTimeout(() => {
      deadlineFired = true;
      capController.abort();
    }, remMs);
    deadlineTimer.unref?.();

    let shot: ComputerUseResult;
    try {
      shot = await runComputerUseTool(
        {
          ...request,
          tool: 'screenshot',
          arguments: captureArgs,
          timeoutMs: Math.max(COMPUTER_USE_MIN_TIMEOUT_MS, Math.min(requestDeadlineMs - Date.now(), remMs)),
        },
        { signal: capController.signal },
      );
    } finally {
      clearTimeout(deadlineTimer);
      signal?.removeEventListener('abort', onParentAbort);
    }
    if (signal?.aborted) {
      const normalized = normalizeError('aborted', request.tool);
      return {
        ok: false,
        kind: 'cancelled',
        result: {
          correlationId: request.correlationId,
          ok: false,
          tool: request.tool,
          content: [],
          durationMs: Date.now() - started,
          error: normalized.error,
          ...(normalized.truncated ? { truncated: true } : {}),
        },
      };
    }
    if (deadlineFired || Date.now() >= waitDeadlineMs) {
      return { ok: false, kind: 'deadline' };
    }
    if (!shot.ok) {
      return {
        ok: false,
        kind: 'error',
        result: {
          correlationId: request.correlationId,
          ok: false,
          tool: request.tool,
          content: [],
          durationMs: Date.now() - started,
          error: shot.error ?? 'screenshot_failed',
          ...(shot.timedOut ? { timedOut: true } : {}),
          ...(shot.truncated ? { truncated: true } : {}),
        },
      };
    }
    const imageItem = shot.content.find((item) => item.type === 'image');
    if (!imageItem || imageItem.type !== 'image' || !imageItem.data) {
      return {
        ok: false,
        kind: 'error',
        result: {
          correlationId: request.correlationId,
          ok: false,
          tool: request.tool,
          content: [],
          durationMs: Date.now() - started,
          error: 'missing_screenshot_image',
        },
      };
    }
    return {
      ok: true,
      bytes: Buffer.from(imageItem.data, 'base64'),
      imageItem,
    };
  };

  const baselineCap = await captureOnce();
  if (!baselineCap.ok) {
    if (baselineCap.kind === 'deadline') {
      return {
        correlationId: request.correlationId,
        ok: false,
        tool: request.tool,
        content: [],
        durationMs: Date.now() - started,
        error: 'screenshot_timeout',
        timedOut: true,
      };
    }
    return baselineCap.result;
  }
  const baselineSampled = await sampleScreenFrame(baselineCap.bytes, region, threshold);
  if (signal?.aborted) {
    const normalized = normalizeError('aborted', request.tool);
    return {
      correlationId: request.correlationId,
      ok: false,
      tool: request.tool,
      content: [],
      durationMs: Date.now() - started,
      error: normalized.error,
      ...(normalized.truncated ? { truncated: true } : {}),
    };
  }
  if (!baselineSampled.ok) {
    return {
      correlationId: request.correlationId,
      ok: false,
      tool: request.tool,
      content: [],
      durationMs: Date.now() - started,
      error: baselineSampled.error,
    };
  }
  if (Date.now() >= waitDeadlineMs) {
    return {
      correlationId: request.correlationId,
      ok: false,
      tool: request.tool,
      content: [],
      durationMs: Date.now() - started,
      error: 'screenshot_timeout',
      timedOut: true,
    };
  }

  const baselineSample = baselineSampled.sample;
  let lastSample = baselineSample;
  let lastImageItem: ComputerUseContentItem = baselineCap.imageItem;
  let samples = 1;
  let changed = false;
  let timedOut = false;
  let diffRatio = 0;

  while (true) {
    if (signal?.aborted) {
      const normalized = normalizeError('aborted', request.tool);
      return {
        correlationId: request.correlationId,
        ok: false,
        tool: request.tool,
        content: [],
        durationMs: Date.now() - started,
        error: normalized.error,
        ...(normalized.truncated ? { truncated: true } : {}),
      };
    }
    const remaining = waitDeadlineMs - Date.now();
    if (remaining <= 0) {
      timedOut = true;
      break;
    }
    try {
      await sleepCancellable(Math.min(pollIntervalMs, remaining), signal);
    } catch {
      const normalized = normalizeError('aborted', request.tool);
      return {
        correlationId: request.correlationId,
        ok: false,
        tool: request.tool,
        content: [],
        durationMs: Date.now() - started,
        error: normalized.error,
        ...(normalized.truncated ? { truncated: true } : {}),
      };
    }
    if (Date.now() >= waitDeadlineMs) {
      timedOut = true;
      break;
    }
    const nextCap = await captureOnce();
    if (!nextCap.ok) {
      if (nextCap.kind === 'deadline') {
        timedOut = true;
        break;
      }
      return nextCap.result;
    }
    const nextSampled = await sampleScreenFrame(nextCap.bytes, region, threshold);
    if (signal?.aborted) {
      const normalized = normalizeError('aborted', request.tool);
      return {
        correlationId: request.correlationId,
        ok: false,
        tool: request.tool,
        content: [],
        durationMs: Date.now() - started,
        error: normalized.error,
        ...(normalized.truncated ? { truncated: true } : {}),
      };
    }
    if (Date.now() >= waitDeadlineMs) {
      timedOut = true;
      break;
    }
    if (!nextSampled.ok) {
      return {
        correlationId: request.correlationId,
        ok: false,
        tool: request.tool,
        content: [],
        durationMs: Date.now() - started,
        error: nextSampled.error,
      };
    }
    samples += 1;
    lastSample = nextSampled.sample;
    lastImageItem = nextCap.imageItem;
    const diff = diffScreenSamples(baselineSample, lastSample, threshold);
    diffRatio = diff.diffRatio;
    if (diff.changed) {
      changed = true;
      break;
    }
  }

  const elapsedMs = Date.now() - started;
  const payload = {
    ok: true,
    changed,
    timedOut,
    elapsedMs,
    samples,
    baselineHash: baselineSample.hash,
    lastHash: lastSample.hash,
    diffRatio,
  };
  const content: ComputerUseContentItem[] = [{ type: 'text', text: JSON.stringify(payload) }];
  let truncated = false;
  if (includeImage && lastImageItem.type === 'image' && lastImageItem.data) {
    if (utf8Bytes(lastImageItem.data) <= COMPUTER_USE_MAX_IMAGE_BASE64_BYTES) {
      content.push(lastImageItem);
    } else {
      truncated = true;
    }
  }
  return {
    correlationId: request.correlationId,
    ok: true,
    tool: request.tool,
    content,
    durationMs: elapsedMs,
    ...(truncated ? { truncated: true } : {}),
  };
}

export async function runComputerUseTool(request: ComputerUseRequest, runContext?: { signal?: AbortSignal }): Promise<ComputerUseResult> {
  const started = Date.now();
  const signal = runContext?.signal;
  if (signal?.aborted) {
    const normalized = normalizeError('aborted', request.tool);
    return {
      correlationId: request.correlationId,
      ok: false,
      tool: request.tool,
      content: [],
      durationMs: 0,
      error: normalized.error,
      ...(normalized.truncated ? { truncated: true } : {}),
    };
  }
  const timeoutMs = Math.min(
    Math.max(request.timeoutMs ?? computerUseDefaultTimeoutMs(request.tool), COMPUTER_USE_MIN_TIMEOUT_MS),
    computerUseMaxTimeoutMs(request.tool),
  );
  const argsObject = request.arguments ?? {};
  const argsJson = JSON.stringify(argsObject);
  if (utf8Bytes(argsJson) > COMPUTER_USE_MAX_ARGUMENT_BYTES) {
    return {
      correlationId: request.correlationId,
      ok: false,
      tool: request.tool,
      content: [],
      durationMs: Date.now() - started,
      error: 'arguments_too_large',
    };
  }
  const uiTreeBlocklist = resolveEffectiveUiTreeBlocklist(request);
  if (isUiTreeBatchPreflightCandidate(request.tool, argsObject)) {
    const topBatchApp = optionalStringArg(argsObject, 'app') ?? optionalStringArg(argsObject, 'expectedApp');
    for (const rawStep of (argsObject.steps as unknown[])) {
      if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) continue;
      const stepRec = rawStep as Record<string, unknown>;
      if (stepRec.tool !== COMPUTER_USE_ACCESSIBILITY_TREE_TOOL && stepRec.tool !== 'get_app_state') continue;
      const stepArgsRec = stepRec.arguments && typeof stepRec.arguments === 'object' && !Array.isArray(stepRec.arguments)
        ? stepRec.arguments as Record<string, unknown>
        : undefined;
      const matched = matchBlockedUiTreeApp([optionalStringArg(stepArgsRec ?? {}, 'app') ?? topBatchApp], uiTreeBlocklist);
      if (matched) return uiTreeBlockedResult(request, started, matched);
    }
  }
  if (request.arguments !== undefined || request.tool === 'action_batch' || request.tool === 'browser_batch') {
    const argsValidation = validateComputerUseArguments(request.tool, request.arguments);
    if (!argsValidation.ok) {
      return {
        correlationId: request.correlationId,
        ok: false,
        tool: request.tool,
        content: [],
        durationMs: Date.now() - started,
        error: argsValidation.error,
      };
    }
  }

  if (request.tool === COMPUTER_USE_UNLOCK_SCREEN_TOOL) {
    return {
      correlationId: request.correlationId,
      ok: false,
      tool: request.tool,
      content: [],
      durationMs: Date.now() - started,
      error: 'unlock_screen_local_forbidden',
    };
  }
  if (request.tool === 'shell_session1') return runShellSession1(request, timeoutMs, started, signal);
  if (isBrowserUseTool(request.tool)) return runBrowserUseTool(request, timeoutMs, started, signal);
  if (request.tool === COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL) {
    return runWaitForScreenChangeTool(request, argsObject, timeoutMs, started, signal);
  }
  const explicitUiTreeApp = (request.tool === COMPUTER_USE_ACCESSIBILITY_TREE_TOOL || request.tool === 'get_app_state')
    ? optionalStringArg(argsObject, 'app')
    : undefined;
  if (explicitUiTreeApp) {
    const blocked = matchBlockedUiTreeApp([explicitUiTreeApp], uiTreeBlocklist);
    if (blocked) {
      return uiTreeBlockedResult(request, started, blocked);
    }
  }
  if (request.tool === 'action_batch') {
    const deadlineMs = started + timeoutMs;
    try {
      return await withNodeDesktopExecLock(deadlineMs, signal, () =>
        runActionBatchTool(request, argsObject, timeoutMs, started, signal, uiTreeBlocklist));
    } catch (lockErr) {
      const code = signal?.aborted ? 'aborted' : (lockErr instanceof DirectInputFailure ? lockErr.code : TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED);
      const normalized = normalizeError(code, request.tool);
      return {
        correlationId: request.correlationId,
        ok: false,
        tool: request.tool,
        content: [],
        durationMs: Date.now() - started,
        error: normalized.error,
        ...(code === TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED ? { timedOut: true } : {}),
        ...(normalized.truncated ? { truncated: true } : {}),
      };
    }
  }

  if (request.tool === 'drag' && argsObject.duration_ms !== undefined) {
    const durationMs = argsObject.duration_ms;
    if (process.platform !== 'win32') {
      return {
        correlationId: request.correlationId,
        ok: false,
        tool: request.tool,
        content: [],
        durationMs: Date.now() - started,
        error: 'drag_duration_unsupported_platform',
      };
    }
    if (typeof durationMs !== 'number'
      || !Number.isInteger(durationMs)
      || durationMs < COMPUTER_USE_DRAG_DURATION_MIN_MS
      || durationMs > COMPUTER_USE_DRAG_DURATION_MAX_MS) {
      return {
        correlationId: request.correlationId,
        ok: false,
        tool: request.tool,
        content: [],
        durationMs: Date.now() - started,
        error: 'invalid_drag_duration_ms',
      };
    }
    if (durationMs + 2_000 > timeoutMs) {
      return {
        correlationId: request.correlationId,
        ok: false,
        tool: request.tool,
        content: [],
        durationMs: Date.now() - started,
        error: 'drag_duration_exceeds_timeout',
      };
    }
  }

  const runStandaloneFastResult = async (doneLabel: string): Promise<ComputerUseResult> => {
    const returnOptions = parseReturnOptions(request.tool, argsObject);
    if ((returnOptions.includeState || returnOptions.includeImage) && !signal?.aborted) {
      try {
        const target = await resolveUiTreeScanTarget(
          [optionalStringArg(argsObject, 'app')],
          uiTreeBlocklist,
          started + timeoutMs,
          signal,
        );
        if (target.blocked) {
          return {
            correlationId: request.correlationId,
            ok: true,
            tool: request.tool,
            content: [{ type: 'text', text: `${doneLabel}\n${formatUiTreeAppBlockedMessage(target.blocked)}` }],
            durationMs: Date.now() - started,
          };
        }
        const boundApp = target.resolvedApp ?? optionalStringArg(argsObject, 'app');
        const snapshotArgs = forwardedComputerUseArgs('get_app_state', {
          ...(boundApp ? { app: boundApp } : {}),
          ...(argsObject.maxNodes !== undefined ? { maxNodes: argsObject.maxNodes } : {}),
          ...(argsObject.maxDepth !== undefined ? { maxDepth: argsObject.maxDepth } : {}),
        });
        const remFast = started + timeoutMs - Date.now();
        if (remFast > 50) {
          const snapshot = await callOpenComputerUseMcpTool(
            'get_app_state', snapshotArgs, remFast,
            request.resourceOwner ?? sessionResourceOwnerFromEnv(),
            { deadlineMs: started + timeoutMs, signal },
          );
          const normalized = await normalizeContent(
            snapshot,
            returnOptions,
            returnOptions.includeState ? argsObject : undefined,
            { deadlineMs: started + timeoutMs, signal },
          );
          return {
            correlationId: request.correlationId,
            ok: true,
            tool: request.tool,
            content: normalized.content.length > 0
              ? normalized.content
              : [{ type: 'text', text: doneLabel }],
            durationMs: Date.now() - started,
            ...(normalized.truncated ? { truncated: true } : {}),
          };
        }
      } catch {
        // The fast OS action already completed; an optional snapshot failure must not replay it.
      }
    }
    return {
      correlationId: request.correlationId,
      ok: true,
      tool: request.tool,
      content: [{ type: 'text', text: doneLabel }],
      durationMs: Date.now() - started,
    };
  };

  const deadlineMs = started + timeoutMs;
  try {
    return await withNodeDesktopExecLock(deadlineMs, signal, async () => {
      if (request.tool === 'type_text') {
        let completed = false;
        try {
          completed = await tryDirectKeyboardTypeText(argsObject, deadlineMs, signal);
        } catch (fastErr) {
          const fatal = (fastErr instanceof DirectInputFailure && (fastErr.opts.partialOrUncertain || fastErr.opts.aborted || fastErr.opts.timedOut))
            || signal?.aborted
            || (fastErr instanceof Error && /abort|timeout|deadline|partial/i.test(fastErr.message))
            || deadlineMs - Date.now() <= 0;
          if (fatal) {
            const rawErr = signal?.aborted
              ? 'aborted'
              : (fastErr instanceof DirectInputFailure ? fastErr.code : (fastErr instanceof Error ? fastErr.message : String(fastErr)));
            const normalized = normalizeError(rawErr, request.tool);
            const isTimedOut = fastErr instanceof DirectInputFailure
              ? Boolean(fastErr.opts.timedOut)
              : /timeout|deadline/i.test(rawErr);
            return {
              correlationId: request.correlationId,
              ok: false,
              tool: request.tool,
              content: [],
              durationMs: Date.now() - started,
              error: normalized.error,
              ...(isTimedOut ? { timedOut: true } : {}),
              ...(normalized.truncated ? { truncated: true } : {}),
            };
          }
          // Fall back to open-computer-use MCP when OS keyboard injection is unavailable before dispatch.
        }
        if (completed) return await runStandaloneFastResult('type_text completed');
      }

      if (request.tool === 'click') {
        let completed = false;
        try {
          completed = await tryDirectCoordinateClick(argsObject, deadlineMs, signal);
        } catch (fastErr) {
          const fatal = (fastErr instanceof DirectInputFailure && (fastErr.opts.partialOrUncertain || fastErr.opts.aborted || fastErr.opts.timedOut))
            || signal?.aborted
            || (fastErr instanceof Error && /abort|timeout|deadline|partial/i.test(fastErr.message))
            || deadlineMs - Date.now() <= 0;
          if (fatal) {
            const rawErr = signal?.aborted
              ? 'aborted'
              : (fastErr instanceof DirectInputFailure ? fastErr.code : (fastErr instanceof Error ? fastErr.message : String(fastErr)));
            const normalized = normalizeError(rawErr, request.tool);
            const isTimedOut = fastErr instanceof DirectInputFailure
              ? Boolean(fastErr.opts.timedOut)
              : /timeout|deadline/i.test(rawErr);
            return {
              correlationId: request.correlationId,
              ok: false,
              tool: request.tool,
              content: [],
              durationMs: Date.now() - started,
              error: normalized.error,
              ...(isTimedOut ? { timedOut: true } : {}),
              ...(normalized.truncated ? { truncated: true } : {}),
            };
          }
          // Fall back to open-computer-use MCP when OS coordinate click is skipped/unavailable before dispatch.
        }
        if (completed) return await runStandaloneFastResult('click completed');
      }

      if (request.tool === 'drag' && isFastWindowsCoordinatePointerActionForTest(request.tool, argsObject)) {
        let completed = false;
        try {
          completed = await runFastWindowsCoordinatePointerAction('drag', argsObject, deadlineMs, signal, true);
        } catch (fastErr) {
          const fatal = signal?.aborted
            || (fastErr instanceof DirectInputFailure && (fastErr.opts.partialOrUncertain || fastErr.opts.aborted || fastErr.opts.timedOut))
            || deadlineMs - Date.now() <= 0;
          if (fatal) {
            const rawErr = signal?.aborted ? 'aborted' : (fastErr instanceof DirectInputFailure ? fastErr.code : TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED);
            const normalized = normalizeError(rawErr, request.tool);
            return {
              correlationId: request.correlationId,
              ok: false,
              tool: request.tool,
              content: [],
              durationMs: Date.now() - started,
              error: normalized.error,
              ...(fastErr instanceof DirectInputFailure && fastErr.opts.timedOut ? { timedOut: true } : {}),
              ...(normalized.truncated ? { truncated: true } : {}),
            };
          }
          // Fall back to open-computer-use for apps/windows that the fast Win32 path cannot target.
        }
        if (completed) return await runStandaloneFastResult(`${request.tool} completed`);
      }

      try {
        throwIfSignalAborted(signal);
        let effectiveArgsObject = argsObject;
        let effectiveArgsJson = argsJson;
        const isStandaloneUiTreeRead = request.tool === COMPUTER_USE_ACCESSIBILITY_TREE_TOOL || request.tool === 'get_app_state';
        if (isStandaloneUiTreeRead && !explicitUiTreeApp && uiTreeBlocklist.length > 0) {
          const initTarget = await resolveUiTreeScanTarget([], uiTreeBlocklist, deadlineMs, signal);
          if (initTarget.blocked) return uiTreeBlockedResult(request, started, initTarget.blocked);
          if (initTarget.resolvedApp) {
            effectiveArgsObject = { ...argsObject, app: initTarget.resolvedApp };
            effectiveArgsJson = JSON.stringify(effectiveArgsObject);
          }
        }
        let parsed: unknown;
        try {
          parsed = await callOpenComputerUseMcpTool(
            request.tool,
            forwardedComputerUseArgs(request.tool, effectiveArgsObject),
            Math.max(1, deadlineMs - Date.now()),
            request.resourceOwner ?? sessionResourceOwnerFromEnv(),
            { deadlineMs, signal, uiTreeBlocklist },
          );
        } catch (mcpErr) {
          if (signal?.aborted) throw mcpErr;
          const remFallback = deadlineMs - Date.now();
          if (remFallback <= 0) throw mcpErr;
          let cliSkipPreload = false;
          if (isStandaloneUiTreeRead) {
            const retryTarget = await resolveUiTreeScanTarget(
              [optionalStringArg(effectiveArgsObject, 'app')],
              uiTreeBlocklist,
              deadlineMs,
              signal,
            );
            if (retryTarget.blocked) return uiTreeBlockedResult(request, started, retryTarget.blocked);
            if (!optionalStringArg(effectiveArgsObject, 'app') && retryTarget.resolvedApp) {
              effectiveArgsObject = { ...effectiveArgsObject, app: retryTarget.resolvedApp };
              effectiveArgsJson = JSON.stringify(effectiveArgsObject);
            }
          } else if (isActionTool(request.tool)) {
            const cliTarget = await resolveUiTreeScanTarget(
              [optionalStringArg(effectiveArgsObject, 'app')],
              uiTreeBlocklist,
              deadlineMs,
              signal,
            );
            cliSkipPreload = Boolean(cliTarget.blocked);
          }
          const bin = await resolveOpenComputerUseBinary();
          throwIfSignalAborted(signal);
          const proc = await execFileBounded(
            bin,
            openComputerUseCallArgs(request.tool, effectiveArgsJson, { skipAppStatePreload: cliSkipPreload }),
            remFallback + 1_000,
            openComputerUseEnv(request.tool),
            signal,
          );
          throwIfSignalAborted(signal);
          const durationMs = Date.now() - started;
          try { parsed = JSON.parse(proc.stdout); } catch {
            if (proc.error) {
              const safeProcErr = request.tool === 'type_text'
                ? mapExecFailureToSafeDirectCode(proc, 'computer_use_cli_failed', signal).code
                : (proc.stderr || proc.error);
              const normalized = normalizeError(safeProcErr, request.tool);
              return {
                correlationId: request.correlationId,
                ok: false,
                tool: request.tool,
                content: [],
                durationMs,
                error: normalized.error,
                ...(proc.timedOut ? { timedOut: true } : {}),
                ...(normalized.truncated ? { truncated: true } : {}),
              };
            }
            const normalized = normalizeError(proc.stderr || proc.stdout || 'computer use tool returned non-json output', request.tool);
            return {
              correlationId: request.correlationId,
              ok: false,
              tool: request.tool,
              content: [],
              durationMs,
              error: normalized.error,
              ...(normalized.truncated ? { truncated: true } : {}),
            };
          }
          parsed = selectOpenComputerUseResult(parsed);
        }
        throwIfSignalAborted(signal);
        const durationMs = Date.now() - started;
        const normalizedResult = await normalizeOpenComputerUseParsedResult(
          request.tool,
          argsObject,
          parsed,
          { deadlineMs, signal },
        );
        if (normalizedResult.isError) {
          const text = normalizedResult.content.find((item) => item.type === 'text')?.text ?? 'computer use tool failed';
          const normalized = normalizeError(text, request.tool);
          const content = normalizedResult.content.some((item) => item.type === 'text')
            ? normalizedResult.content.map((item) => item.type === 'text' ? { ...item, text: normalized.error } : item)
            : [{ type: 'text' as const, text: normalized.error }, ...normalizedResult.content];
          return {
            correlationId: request.correlationId,
            ok: false,
            tool: request.tool,
            content,
            durationMs,
            error: normalized.error,
            ...(normalizedResult.truncated || normalized.truncated ? { truncated: true } : {}),
          };
        }
        const returnStateAfter = typeof argsObject.returnStateAfter === 'string' ? argsObject.returnStateAfter : 'none';
        const hasRichStateText = hasUsefulStructuredState(normalizedResult.content);
        const hasImage = normalizedResult.content.some((item) => item.type === 'image');
        const needFollowUp = isActionTool(request.tool)
          && returnStateAfter !== 'none'
          && (!hasRichStateText || (returnStateAfter === 'snapshot' && !hasImage));
        const remMs = deadlineMs - Date.now();
        if (needFollowUp && !signal?.aborted && remMs > 100) {
          try {
            const target = await resolveUiTreeScanTarget(
              [optionalStringArg(argsObject, 'app')],
              uiTreeBlocklist,
              deadlineMs,
              signal,
            );
            if (target.blocked) {
              normalizedResult.content.push({ type: 'text', text: formatUiTreeAppBlockedMessage(target.blocked) });
            } else {
              const boundApp = target.resolvedApp ?? optionalStringArg(argsObject, 'app');
              const owner = request.resourceOwner ?? sessionResourceOwnerFromEnv();
              const stateRaw = await callOpenComputerUseMcpTool(
                'get_app_state',
                forwardedComputerUseArgs('get_app_state', {
                  ...(boundApp ? { app: boundApp } : {}),
                  ...(argsObject.maxNodes !== undefined ? { maxNodes: argsObject.maxNodes } : {}),
                  ...(argsObject.maxDepth !== undefined ? { maxDepth: argsObject.maxDepth } : {}),
                }),
                remMs,
                owner,
                { deadlineMs, signal },
              );
              const stateNorm = await normalizeOpenComputerUseParsedResult('get_app_state', {
                ...argsObject,
                includeState: true,
                ...(returnStateAfter === 'snapshot' ? { includeImage: true } : {}),
              }, stateRaw, { deadlineMs, signal });
              if (!stateNorm.isError) {
                normalizedResult.content.push(...stateNorm.content);
                normalizedResult.truncated ||= stateNorm.truncated;
              }
            }
          } catch {
            // Action already completed; ignore optional post-action state error.
          }
        }
        return {
          correlationId: request.correlationId,
          ok: true,
          tool: request.tool,
          content: normalizedResult.content,
          durationMs,
          ...(normalizedResult.truncated ? { truncated: true } : {}),
        };
      } catch (error) {
        const normalized = normalizeError(error instanceof Error ? error.message : String(error), request.tool);
        return {
          correlationId: request.correlationId,
          ok: false,
          tool: request.tool,
          content: [],
          durationMs: Date.now() - started,
          error: normalized.error,
          ...(normalized.truncated ? { truncated: true } : {}),
        };
      }
    });
  } catch (lockErr) {
    const code = signal?.aborted ? 'aborted' : (lockErr instanceof DirectInputFailure ? lockErr.code : TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED);
    const normalized = normalizeError(code, request.tool);
    return {
      correlationId: request.correlationId,
      ok: false,
      tool: request.tool,
      content: [],
      durationMs: Date.now() - started,
      error: normalized.error,
      ...(code === TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED ? { timedOut: true } : {}),
      ...(normalized.truncated ? { truncated: true } : {}),
    };
  }
}

export {
  macosDisclaimedTrampolineCandidates as macosDisclaimedTrampolineCandidatesForTest,
  parseForegroundContextFromListApps as parseForegroundContextFromListAppsForTest,
  parseForegroundContextFromAppState as parseForegroundContextFromAppStateForTest,
};
