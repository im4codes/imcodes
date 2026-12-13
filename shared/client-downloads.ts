/**
 * Shared protocol constants and response contract for resolving
 * `/api/downloads/latest/:target` and Android APK release manifests
 * across server and web.
 */

export const CLIENT_DOWNLOAD_API_PREFIX = '/api/downloads/' as const;
export const DEFAULT_CLIENT_DOWNLOAD_CDN_BASE_URL = 'https://dl.im.codes' as const;
export const CLIENT_DOWNLOAD_RELEASE_MANIFEST_FILENAME = 'release-artifacts-manifest.json' as const;

export const CLIENT_DOWNLOAD_RESOLVE_QUERY_PARAM = 'resolve' as const;
export const CLIENT_DOWNLOAD_RESOLVE_QUERY_VALUE = 'json' as const;

export const CLIENT_DOWNLOAD_RESOLVE_MODES = {
  REDIRECT: 'redirect',
  STREAM: 'stream',
  MANIFEST: 'manifest',
} as const;

export type ClientDownloadResolveMode =
  (typeof CLIENT_DOWNLOAD_RESOLVE_MODES)[keyof typeof CLIENT_DOWNLOAD_RESOLVE_MODES];

export type ClientDownloadChannel = 'master' | 'dev';

export type ClientDownloadResolveResponse =
  | {
      ok: true;
      mode: typeof CLIENT_DOWNLOAD_RESOLVE_MODES.REDIRECT;
      url: string;
    }
  | {
      ok: true;
      mode: typeof CLIENT_DOWNLOAD_RESOLVE_MODES.MANIFEST;
      url: null;
      manifestUrl: string;
      artifactKey: string;
      channel: ClientDownloadChannel;
    }
  | {
      ok: true;
      mode: typeof CLIENT_DOWNLOAD_RESOLVE_MODES.STREAM;
      url: null;
    };

export const DESKTOP_DOWNLOAD_TARGET_MANIFEST_KEYS = Object.freeze({
  'desktop-mac': 'desktop-installer-pkg:mac:arm64',
  'desktop-mac-intel': 'desktop-installer-pkg:mac:x64',
  'desktop-win': 'desktop-installer-exe:win:x64',
  'desktop-linux-deb': 'desktop-installer-deb:linux:x64',
  'desktop-linux-sh': 'desktop-installer-sh:linux:x64',
} as const);

export type DesktopDownloadTarget = keyof typeof DESKTOP_DOWNLOAD_TARGET_MANIFEST_KEYS;

export const PC_APP_DOWNLOAD_TARGETS = Object.freeze({
  'pc-app-mac': 'mac',
  'pc-app-win': 'win',
} as const);

export type PcAppDownloadTarget = keyof typeof PC_APP_DOWNLOAD_TARGETS;
export type PcAppDownloadPlatform = (typeof PC_APP_DOWNLOAD_TARGETS)[PcAppDownloadTarget];

export const PC_APP_MANIFEST_FILENAMES: Readonly<Record<PcAppDownloadPlatform, string>> = Object.freeze({
  win: 'latest.yml',
  mac: 'latest-mac.yml',
});

export function resolvePcAppPlatform(target: string): PcAppDownloadPlatform | null {
  return Object.prototype.hasOwnProperty.call(PC_APP_DOWNLOAD_TARGETS, target)
    ? PC_APP_DOWNLOAD_TARGETS[target as PcAppDownloadTarget]
    : null;
}

export function resolvePcAppR2Prefix(channel: ClientDownloadChannel): string {
  return channel === 'dev' ? 'dev/pc-app' : 'pc-app';
}

export function resolveDesktopManifestArtifactKey(target: string): string | null {
  return Object.prototype.hasOwnProperty.call(DESKTOP_DOWNLOAD_TARGET_MANIFEST_KEYS, target)
    ? DESKTOP_DOWNLOAD_TARGET_MANIFEST_KEYS[target as DesktopDownloadTarget]
    : null;
}

export const ANDROID_FLAVORS = {
  WITH_FCM: 'withFcm',
  WITHOUT_FCM: 'withoutFcm',
} as const;

export type AndroidFlavor = (typeof ANDROID_FLAVORS)[keyof typeof ANDROID_FLAVORS];

export const ANDROID_RELEASE_MANIFEST_PATH = '/api/downloads/android/manifest' as const;
export const ANDROID_RELEASE_CHANNEL_HEADER = 'X-IMCodes-Release-Channel' as const;

export interface AndroidReleaseVariant {
  sha256: string;
  sizeBytes: number;
  downloadPath: string;
}

export interface AndroidReleaseManifestResponse {
  schemaVersion: 1;
  version: string;
  versionCode?: number;
  tag: string;
  updatedAt: string;
  variants: {
    withFcm: AndroidReleaseVariant;
    withoutFcm: AndroidReleaseVariant;
  };
}

export interface AndroidApkUpdateCompareInput {
  currentVersionCode?: number | null;
  currentVersionName?: string | null;
  remoteVersionCode?: number | null;
  remoteVersionName?: string | null;
}

interface ParsedDottedVersion {
  nums: number[];
  prerelease: string | null;
}

function parseDottedVersion(raw: string | null | undefined): ParsedDottedVersion | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^v/i, '').split('+')[0]?.trim() ?? '';
  if (!trimmed) return null;
  const dashIdx = trimmed.indexOf('-');
  const core = dashIdx === -1 ? trimmed : trimmed.slice(0, dashIdx);
  const prerelease = dashIdx === -1 ? null : (trimmed.slice(dashIdx + 1).trim() || null);
  if (!/^\d+(?:\.\d+)*$/.test(core)) return null;
  const nums = core.split('.').map((part) => Number(part));
  if (nums.some((n) => !Number.isSafeInteger(n) || n < 0)) return null;
  return { nums, prerelease };
}

function comparePrerelease(remote: string | null, current: string | null): number {
  if (remote === current) return 0;
  if (remote === null) return 1;
  if (current === null) return -1;
  const aParts = remote.split('.');
  const bParts = current.split('.');
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    const a = aParts[i];
    const b = bParts[i];
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    if (a === b) continue;
    const aNum = /^\d+$/.test(a) ? Number(a) : null;
    const bNum = /^\d+$/.test(b) ? Number(b) : null;
    if (aNum !== null && bNum !== null) {
      return aNum > bNum ? 1 : -1;
    }
    if (aNum !== null) return -1;
    if (bNum !== null) return 1;
    return a > b ? 1 : -1;
  }
  return 0;
}

/**
 * Determine whether a remote Android APK release is newer than the installed APK.
 * Uses numeric `versionCode` when both values are valid positive integers, and
 * falls back to dotted-numeric / semver `versionName` comparison when remote
 * `versionCode` is absent for schemaVersion=1 backward compatibility.
 */
export function isAndroidApkUpdateAvailable(input: AndroidApkUpdateCompareInput): boolean {
  const { currentVersionCode, currentVersionName, remoteVersionCode, remoteVersionName } = input;
  const hasCurrentCode =
    typeof currentVersionCode === 'number' && Number.isSafeInteger(currentVersionCode) && currentVersionCode > 0;
  const hasRemoteCode =
    typeof remoteVersionCode === 'number' && Number.isSafeInteger(remoteVersionCode) && remoteVersionCode > 0;

  if (hasRemoteCode && hasCurrentCode) {
    return remoteVersionCode > currentVersionCode;
  }

  const remoteParsed = parseDottedVersion(remoteVersionName);
  const currentParsed = parseDottedVersion(currentVersionName);
  if (!remoteParsed || !currentParsed) return false;

  const maxLen = Math.max(remoteParsed.nums.length, currentParsed.nums.length);
  for (let i = 0; i < maxLen; i++) {
    const r = remoteParsed.nums[i] ?? 0;
    const c = currentParsed.nums[i] ?? 0;
    if (r !== c) return r > c;
  }

  return comparePrerelease(remoteParsed.prerelease, currentParsed.prerelease) > 0;
}
