import { mergeProcessEnv } from '../../../shared/hook-session-credential.js';
import { accessSync, constants as fsConstants, existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { PROVIDER_ERROR_CODES, type ProviderConfig } from '../transport-provider.js';
import type {
  ProviderDelegationNotification,
} from '../transport-provider.js';
import {
  AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES,
  type AgentDelegationNotificationResult,
} from '../../../shared/agent-delegation.js';
import {
  CODEBUDDY_CHINA_DEFAULT_MODEL,
  CODEBUDDY_CLI_PATH_ENVIRONMENT_VARIABLE,
  CODEBUDDY_ENVIRONMENT_VARIABLE,
  CODEBUDDY_PROVIDER_IDS,
  CODEBUDDY_REGIONS,
  type CodeBuddyProviderId,
  type CodeBuddyRegion,
} from '../../../shared/codebuddy.js';
import { getNpmUserBinDir, getWindowsEnvValue, joinSmart } from '../transport-paths.js';
import {
  applyCaseInsensitiveEnvEntries,
  CodeBuddyStreamableHttpServer,
  StreamableHttpUnsupportedError,
} from './codebuddy-streamable-http.js';
import {
  getAcpPosixSearchDirs,
  KimiSdkProvider,
  type AcpCliProviderProfile,
  type AcpExecutableFingerprint,
  type MultiplexedAcpServerHooks,
} from './kimi-sdk.js';

const CODEBUDDY_CLI_NAME = 'codebuddy';
const WORKBUDDY_MACOS_CLI = '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy';
export const CODEBUDDY_DEFERRED_QUEUE_ENVIRONMENT_VARIABLE = 'CODEBUDDY_CODE_MESSAGE_QUEUE_DEFERRED_DISPATCH';
const WORKBUDDY_LITE_WB_ENTRYPOINT = 'codebuddy-lite-wb.mjs';
const SUPPORTED_WIN_BINARY_EXTS = new Set(['.com', '.exe', '.bat', '.cmd']);
const DEFAULT_WIN_PATHEXT = '.COM;.EXE;.BAT;.CMD';

export const WORKBUDDY_LITE_WB_UNSUPPORTED_REASON =
  'WorkBuddy bundled CLI does not support ACP (lite-wb only); install standalone codebuddy CLI';

export const WORKBUDDY_FULL_ACP_ENTRYPOINTS = [
  'codebuddy-headless.js',
  'codebuddy-headless.cjs',
  'codebuddy-headless.mjs',
  'codebuddy.js',
  'codebuddy.cjs',
  'codebuddy.mjs',
] as const;

export interface CodeBuddyBinaryResolutionDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  isExecutableFile?: (filePath: string) => boolean;
  fileExists?: (filePath: string) => boolean;
  resolveRealPath?: (filePath: string) => string | undefined;
  listSubdirs?: (dirPath: string) => string[];
}

export type BundledWorkBuddyProbeResult =
  | { status: 'none' }
  | { status: 'acp_ready'; path: string }
  | { status: 'incompatible_lite_wb'; path: string };

export interface StandaloneCodeBuddyResolutionResult {
  path: string | null;
  sawExcludedWorkBuddy: boolean;
  sawIncompatibleWorkBuddy: boolean;
}

type WorkBuddyBundleClass = 'full_acp' | 'lite_wb_only' | 'missing_dist';

let discoveryDepsOverride: CodeBuddyBinaryResolutionDeps | undefined;

export function __setCodeBuddyDiscoveryDepsForTests(deps?: CodeBuddyBinaryResolutionDeps): void {
  discoveryDepsOverride = deps;
}

function defaultResolveRealPathSync(filePath: string): string | undefined {
  try {
    return realpathSync(filePath);
  } catch {
    return undefined;
  }
}

function defaultIsExecutableFileSync(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const info = statSync(filePath);
    if (!info.isFile()) return false;
    if (platform === 'win32') return true;
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultListSubdirsSync(dirPath: string): string[] {
  try {
    return readdirSync(dirPath, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function pathModuleForTarget(filePath: string) {
  return filePath.includes('\\') && !filePath.includes('/') ? path.win32 : path.posix;
}

function normalizePathForCompare(filePath: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    return path.win32.normalize(filePath.replace(/\//g, '\\')).toLowerCase();
  }
  return path.posix.normalize(filePath);
}

function uniqueNonEmptyPaths(values: Array<string | undefined>, platform: NodeJS.Platform): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = normalizePathForCompare(trimmed, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

export function isLaunchableCodeBuddyPathOnPlatform(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'win32') return true;
  const ext = path.win32.extname(filePath).toLowerCase();
  return SUPPORTED_WIN_BINARY_EXTS.has(ext);
}

function isWorkBuddyBundledLayoutPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/');
  return /(?:^|\/)WorkBuddy(?:\.app)?\/(?:.*\/)?cli\/bin\/codebuddy(?:\.(?:com|exe|bat|cmd))?$/i.test(normalized);
}

function compareWorkBuddyVersionsDesc(a: string, b: string): number {
  const partsA = a.split(/[.-]/);
  const partsB = b.split(/[.-]/);
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i += 1) {
    const segA = partsA[i] ?? '';
    const segB = partsB[i] ?? '';
    const numA = /^\d+$/.test(segA) ? Number(segA) : Number.NaN;
    const numB = /^\d+$/.test(segB) ? Number(segB) : Number.NaN;
    if (Number.isFinite(numA) && Number.isFinite(numB)) {
      if (numA !== numB) return numB - numA;
    } else {
      const cmp = segB.localeCompare(segA);
      if (cmp !== 0) return cmp;
    }
  }
  return b.localeCompare(a);
}

function isUsableWorkBuddyVersionDirName(name: string): boolean {
  const trimmed = name.trim();
  return Boolean(trimmed) && !trimmed.startsWith('.') && !/\.new$/i.test(trimmed);
}

function getWorkBuddyWindowsInstallRoots(env: NodeJS.ProcessEnv): string[] {
  const localAppData = getWindowsEnvValue(env, 'LOCALAPPDATA')?.trim();
  if (!localAppData) return [];
  return [
    joinSmart(localAppData, 'Programs', 'WorkBuddy'),
    joinSmart(localAppData, 'WorkBuddy'),
  ];
}

function getWorkBuddyWindowsBinCandidatesForBase(baseDir: string): string[] {
  return [
    joinSmart(baseDir, 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy.exe'),
    joinSmart(baseDir, 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy'),
  ];
}

function buildWindowsWorkBuddyCandidatesWithVersions(
  root: string,
  versionDirNames: readonly string[],
): string[] {
  const sortedVersions = [...new Set(versionDirNames.filter(isUsableWorkBuddyVersionDirName))]
    .sort(compareWorkBuddyVersionsDesc);
  const out: string[] = [];
  for (const ver of sortedVersions) {
    out.push(...getWorkBuddyWindowsBinCandidatesForBase(joinSmart(root, 'versions', ver)));
  }
  out.push(...getWorkBuddyWindowsBinCandidatesForBase(root));
  return out;
}

export function getWorkBuddyCliCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  listSubdirs: (dirPath: string) => string[] = defaultListSubdirsSync,
): string[] {
  if (platform === 'darwin') {
    return [WORKBUDDY_MACOS_CLI];
  }
  if (platform === 'win32') {
    const candidates: string[] = [];
    for (const root of getWorkBuddyWindowsInstallRoots(env)) {
      const versionsDir = joinSmart(root, 'versions');
      candidates.push(...buildWindowsWorkBuddyCandidatesWithVersions(root, listSubdirs(versionsDir)));
    }
    return candidates;
  }
  return [];
}

export async function getWorkBuddyCliCandidatesAsync(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  listSubdirs?: (dirPath: string) => Promise<string[]>,
): Promise<string[]> {
  if (platform === 'darwin') {
    return [WORKBUDDY_MACOS_CLI];
  }
  if (platform === 'win32') {
    const candidates: string[] = [];
    for (const root of getWorkBuddyWindowsInstallRoots(env)) {
      const versionsDir = joinSmart(root, 'versions');
      const versionDirNames = listSubdirs ? await listSubdirs(versionsDir) : [];
      candidates.push(...buildWindowsWorkBuddyCandidatesWithVersions(root, versionDirNames));
    }
    return candidates;
  }
  return [];
}

function getWorkBuddyDistDirs(cliPath: string, resolvedPath?: string): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  const addFromBinary = (targetPath: string) => {
    const p = pathModuleForTarget(targetPath);
    const binOrDistDir = p.dirname(targetPath);
    const candidates = [p.join(p.dirname(binOrDistDir), 'dist')];
    if (p.basename(binOrDistDir).toLowerCase() === 'dist') {
      candidates.unshift(binOrDistDir);
    }
    for (const dir of candidates) {
      if (!seen.has(dir)) {
        seen.add(dir);
        dirs.push(dir);
      }
    }
  };
  addFromBinary(cliPath);
  if (resolvedPath && resolvedPath !== cliPath) {
    addFromBinary(resolvedPath);
  }
  return dirs;
}

/**
 * Resolve all full ACP bundle entrypoints under `../dist/` relative to a
 * WorkBuddy `cli/bin/codebuddy(.exe)` launcher (and its resolved symlink target
 * when present). Never matches `codebuddy-lite-wb.mjs`.
 */
export function getWorkBuddyDistEntryCandidates(cliPath: string, resolvedPath?: string): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const distDir of getWorkBuddyDistDirs(cliPath, resolvedPath)) {
    const p = pathModuleForTarget(distDir);
    for (const entry of WORKBUDDY_FULL_ACP_ENTRYPOINTS) {
      const full = p.join(distDir, entry);
      if (!seen.has(full)) {
        seen.add(full);
        candidates.push(full);
      }
    }
  }
  return candidates;
}

function getWorkBuddyLiteWbEntryCandidates(cliPath: string, resolvedPath?: string): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const distDir of getWorkBuddyDistDirs(cliPath, resolvedPath)) {
    const p = pathModuleForTarget(distDir);
    const full = p.join(distDir, WORKBUDDY_LITE_WB_ENTRYPOINT);
    if (!seen.has(full)) {
      seen.add(full);
      candidates.push(full);
    }
  }
  return candidates;
}

function classifyWorkBuddyBundleSync(
  cliPath: string,
  resolvedPath: string | undefined,
  fileExists: (filePath: string) => boolean,
): WorkBuddyBundleClass {
  if (getWorkBuddyDistEntryCandidates(cliPath, resolvedPath).some((entry) => fileExists(entry))) {
    return 'full_acp';
  }
  if (getWorkBuddyLiteWbEntryCandidates(cliPath, resolvedPath).some((entry) => fileExists(entry))) {
    return 'lite_wb_only';
  }
  return 'missing_dist';
}

async function classifyWorkBuddyBundleAsync(
  cliPath: string,
  resolvedPath: string | undefined,
  fileExists: (filePath: string) => Promise<boolean>,
): Promise<WorkBuddyBundleClass> {
  for (const entry of getWorkBuddyDistEntryCandidates(cliPath, resolvedPath)) {
    if (await fileExists(entry)) return 'full_acp';
  }
  for (const entry of getWorkBuddyLiteWbEntryCandidates(cliPath, resolvedPath)) {
    if (await fileExists(entry)) return 'lite_wb_only';
  }
  return 'missing_dist';
}

export function inspectBundledWorkBuddyCliSync(deps?: CodeBuddyBinaryResolutionDeps): BundledWorkBuddyProbeResult {
  const effective = deps ?? discoveryDepsOverride;
  const platform = effective?.platform ?? process.platform;
  const env = effective?.env ?? process.env;
  const fileExists = effective?.fileExists ?? existsSync;
  const isExecutableFile = effective?.isExecutableFile
    ?? effective?.fileExists
    ?? ((filePath: string) => defaultIsExecutableFileSync(filePath, platform));
  const resolveRealPath = effective?.resolveRealPath
    ?? (effective?.fileExists || effective?.isExecutableFile ? undefined : defaultResolveRealPathSync);
  const listSubdirs = effective?.listSubdirs
    ?? (effective?.fileExists || effective?.isExecutableFile ? () => [] : defaultListSubdirsSync);

  let incompatiblePath: string | undefined;
  for (const candidate of getWorkBuddyCliCandidates(platform, env, listSubdirs)) {
    if (!isExecutableFile(candidate)) continue;
    const resolved = resolveRealPath?.(candidate);
    const bundleClass = classifyWorkBuddyBundleSync(candidate, resolved, fileExists);
    if (bundleClass === 'full_acp') {
      // On Windows, an extensionless `cli/bin/codebuddy` script cannot be spawned directly
      // with shell: false; only use it for lite-wb detection so it never hijacks a working `.exe`.
      if (isLaunchableCodeBuddyPathOnPlatform(candidate, platform)) {
        return { status: 'acp_ready', path: candidate };
      }
      continue;
    }
    incompatiblePath ??= candidate;
  }
  return incompatiblePath
    ? { status: 'incompatible_lite_wb', path: incompatiblePath }
    : { status: 'none' };
}

export async function inspectBundledWorkBuddyCliAsync(deps: {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  isExecutableFile: (filePath: string) => Promise<boolean>;
  fileExists: (filePath: string) => Promise<boolean>;
  resolveRealPath?: (filePath: string) => Promise<string | undefined>;
  listSubdirs?: (dirPath: string) => Promise<string[]>;
  candidates?: readonly string[];
}): Promise<BundledWorkBuddyProbeResult> {
  let incompatiblePath: string | undefined;
  const candidates = deps.candidates ?? await getWorkBuddyCliCandidatesAsync(deps.platform, deps.env, deps.listSubdirs);
  for (const candidate of candidates) {
    if (!(await deps.isExecutableFile(candidate))) continue;
    const resolved = deps.resolveRealPath ? await deps.resolveRealPath(candidate) : undefined;
    const bundleClass = await classifyWorkBuddyBundleAsync(candidate, resolved, deps.fileExists);
    if (bundleClass === 'full_acp') {
      if (isLaunchableCodeBuddyPathOnPlatform(candidate, deps.platform)) {
        return { status: 'acp_ready', path: candidate };
      }
      continue;
    }
    incompatiblePath ??= candidate;
  }
  return incompatiblePath
    ? { status: 'incompatible_lite_wb', path: incompatiblePath }
    : { status: 'none' };
}

function getWindowsGlobalCliDirs(env: NodeJS.ProcessEnv): string[] {
  const appData = getWindowsEnvValue(env, 'APPDATA')?.trim();
  const userProfile = getWindowsEnvValue(env, 'USERPROFILE')?.trim();
  return uniqueNonEmptyPaths([
    appData ? joinSmart(appData, 'npm') : undefined,
    userProfile ? joinSmart(userProfile, 'AppData', 'Roaming', 'npm') : undefined,
  ], 'win32');
}

function getWindowsLaunchableCodeBuddyNames(env: NodeJS.ProcessEnv): string[] {
  const rawPathExt = getWindowsEnvValue(env, 'PATHEXT') ?? DEFAULT_WIN_PATHEXT;
  const exts = rawPathExt
    .split(';')
    .map((ext) => ext.trim())
    .filter((ext) => SUPPORTED_WIN_BINARY_EXTS.has(ext.toLowerCase()))
    .flatMap((ext) => [ext.toLowerCase(), ext]);
  const effectiveExts = exts.length > 0 ? exts : ['.com', '.exe', '.bat', '.cmd'];
  const seen = new Set<string>();
  const names: string[] = [];
  for (const ext of effectiveExts) {
    const fileName = `${CODEBUDDY_CLI_NAME}${ext}`;
    if (!seen.has(fileName)) {
      seen.add(fileName);
      names.push(fileName);
    }
  }
  return names;
}

function getStandaloneSearchCandidates(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  homeDir: string | undefined,
): string[] {
  const trimmedHome = homeDir?.trim();
  if (platform === 'win32') {
    // Preserve baseline `~/.local/bin/codebuddy.exe` and official native `%LOCALAPPDATA%\codebuddy\bin\codebuddy.exe`
    // lookup regardless of PATHEXT; apply PATHEXT only to PATH and npm dirs.
    const localAppData = getWindowsEnvValue(env, 'LOCALAPPDATA')?.trim()
      || (trimmedHome ? joinSmart(trimmedHome, 'AppData', 'Local') : undefined);
    const fixedLocalExe = localAppData
      ? joinSmart(localAppData, 'codebuddy', 'bin', `${CODEBUDDY_CLI_NAME}.exe`)
      : undefined;
    const fixedUserExe = trimmedHome
      ? joinSmart(trimmedHome, '.local', 'bin', `${CODEBUDDY_CLI_NAME}.exe`)
      : undefined;
    const winUserNpmDir = trimmedHome ? getNpmUserBinDir('win32', trimmedHome) ?? undefined : undefined;
    const pathEntries = (getWindowsEnvValue(env, 'PATH') ?? '').split(';');
    const dirs = uniqueNonEmptyPaths([
      ...pathEntries,
      ...getWindowsGlobalCliDirs(env),
      winUserNpmDir,
    ], 'win32');
    const fileNames = getWindowsLaunchableCodeBuddyNames(env);
    return uniqueNonEmptyPaths([
      fixedLocalExe,
      fixedUserExe,
      ...dirs.flatMap((dir) => fileNames.map((fileName) => joinSmart(dir, fileName))),
    ], 'win32');
  }
  const fixedUserCli = trimmedHome
    ? path.posix.join(trimmedHome, '.local', 'bin', CODEBUDDY_CLI_NAME)
    : undefined;
  const dirs = uniqueNonEmptyPaths(
    getAcpPosixSearchDirs(env.PATH, trimmedHome),
    platform,
  );
  return uniqueNonEmptyPaths([
    fixedUserCli,
    ...dirs.map((dir) => path.posix.join(dir, CODEBUDDY_CLI_NAME)),
  ], platform);
}

function buildExcludedWorkBuddySetSync(
  workbuddyCandidates: readonly string[],
  platform: NodeJS.Platform,
  resolveRealPath?: (filePath: string) => string | undefined,
): Set<string> {
  const excluded = new Set<string>();
  for (const candidate of workbuddyCandidates) {
    excluded.add(normalizePathForCompare(candidate, platform));
    const resolved = resolveRealPath?.(candidate);
    if (resolved) excluded.add(normalizePathForCompare(resolved, platform));
  }
  return excluded;
}

async function buildExcludedWorkBuddySetAsync(
  workbuddyCandidates: readonly string[],
  platform: NodeJS.Platform,
  resolveRealPath?: (filePath: string) => Promise<string | undefined>,
): Promise<Set<string>> {
  const excluded = new Set<string>();
  for (const candidate of workbuddyCandidates) {
    excluded.add(normalizePathForCompare(candidate, platform));
    const resolved = resolveRealPath ? await resolveRealPath(candidate) : undefined;
    if (resolved) excluded.add(normalizePathForCompare(resolved, platform));
  }
  return excluded;
}

function matchesWorkBuddyIdentity(
  candidatePath: string,
  resolvedPath: string | undefined,
  platform: NodeJS.Platform,
  excludedSet: ReadonlySet<string>,
): boolean {
  if (excludedSet.has(normalizePathForCompare(candidatePath, platform))) return true;
  if (resolvedPath && excludedSet.has(normalizePathForCompare(resolvedPath, platform))) return true;
  if (isWorkBuddyBundledLayoutPath(candidatePath)) return true;
  if (resolvedPath && isWorkBuddyBundledLayoutPath(resolvedPath)) return true;
  return false;
}

export function resolveStandaloneCodeBuddyCliSync(
  deps?: CodeBuddyBinaryResolutionDeps,
  workbuddyCandidates?: readonly string[],
): StandaloneCodeBuddyResolutionResult {
  const effective = deps ?? discoveryDepsOverride;
  const platform = effective?.platform ?? process.platform;
  const env = effective?.env ?? process.env;
  const homeDir = effective?.homeDir ?? homedir();
  const fileExists = effective?.fileExists ?? existsSync;
  const isExecutableFile = effective?.isExecutableFile
    ?? effective?.fileExists
    ?? ((filePath: string) => defaultIsExecutableFileSync(filePath, platform));
  const resolveRealPath = effective?.resolveRealPath
    ?? (effective?.fileExists || effective?.isExecutableFile ? undefined : defaultResolveRealPathSync);
  const listSubdirs = effective?.listSubdirs
    ?? (effective?.fileExists || effective?.isExecutableFile ? () => [] : defaultListSubdirsSync);

  const bundledCandidates = workbuddyCandidates ?? getWorkBuddyCliCandidates(platform, env, listSubdirs);
  const excludedSet = buildExcludedWorkBuddySetSync(bundledCandidates, platform, resolveRealPath);

  let sawExcludedWorkBuddy = false;
  let sawIncompatibleWorkBuddy = false;

  for (const candidate of getStandaloneSearchCandidates(platform, env, homeDir)) {
    if (!isLaunchableCodeBuddyPathOnPlatform(candidate, platform)) continue;
    if (!isExecutableFile(candidate)) continue;
    const resolved = resolveRealPath?.(candidate);
    const isWorkBuddy = matchesWorkBuddyIdentity(candidate, resolved, platform, excludedSet);
    const bundleClass = isWorkBuddy
      ? classifyWorkBuddyBundleSync(candidate, resolved, fileExists)
      : (getWorkBuddyLiteWbEntryCandidates(candidate, resolved).some((entry) => fileExists(entry))
          && !getWorkBuddyDistEntryCandidates(candidate, resolved).some((entry) => fileExists(entry))
          ? 'lite_wb_only'
          : 'full_acp');
    if (isWorkBuddy || bundleClass === 'lite_wb_only') {
      sawExcludedWorkBuddy = true;
      if (bundleClass !== 'full_acp') {
        sawIncompatibleWorkBuddy = true;
      }
      continue;
    }
    return { path: candidate, sawExcludedWorkBuddy, sawIncompatibleWorkBuddy };
  }

  return { path: null, sawExcludedWorkBuddy, sawIncompatibleWorkBuddy };
}

export async function resolveStandaloneCodeBuddyCliAsync(deps: {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  homeDir: string;
  isExecutableFile?: (filePath: string) => Promise<boolean>;
  fileExists: (filePath: string) => Promise<boolean>;
  resolveRealPath?: (filePath: string) => Promise<string | undefined>;
  listSubdirs?: (dirPath: string) => Promise<string[]>;
  workbuddyCandidates?: readonly string[];
}): Promise<StandaloneCodeBuddyResolutionResult> {
  const isExecutableFile = deps.isExecutableFile ?? deps.fileExists;
  const bundledCandidates = deps.workbuddyCandidates
    ?? await getWorkBuddyCliCandidatesAsync(deps.platform, deps.env, deps.listSubdirs);
  const excludedSet = await buildExcludedWorkBuddySetAsync(bundledCandidates, deps.platform, deps.resolveRealPath);

  let sawExcludedWorkBuddy = false;
  let sawIncompatibleWorkBuddy = false;

  for (const candidate of getStandaloneSearchCandidates(deps.platform, deps.env, deps.homeDir)) {
    if (!isLaunchableCodeBuddyPathOnPlatform(candidate, deps.platform)) continue;
    if (!(await isExecutableFile(candidate))) continue;
    const resolved = deps.resolveRealPath ? await deps.resolveRealPath(candidate) : undefined;
    const isWorkBuddy = matchesWorkBuddyIdentity(candidate, resolved, deps.platform, excludedSet);
    let isLiteWbOnly = false;
    let isFullAcp = false;
    if (isWorkBuddy) {
      const bundleClass = await classifyWorkBuddyBundleAsync(candidate, resolved, deps.fileExists);
      isFullAcp = bundleClass === 'full_acp';
      isLiteWbOnly = bundleClass !== 'full_acp';
    } else {
      let hasLiteWb = false;
      for (const entry of getWorkBuddyLiteWbEntryCandidates(candidate, resolved)) {
        if (await deps.fileExists(entry)) {
          hasLiteWb = true;
          break;
        }
      }
      if (hasLiteWb) {
        let hasFull = false;
        for (const entry of getWorkBuddyDistEntryCandidates(candidate, resolved)) {
          if (await deps.fileExists(entry)) {
            hasFull = true;
            break;
          }
        }
        isLiteWbOnly = !hasFull;
      }
    }
    if (isWorkBuddy || isLiteWbOnly) {
      sawExcludedWorkBuddy = true;
      if (isLiteWbOnly || (isWorkBuddy && !isFullAcp)) {
        sawIncompatibleWorkBuddy = true;
      }
      continue;
    }
    return { path: candidate, sawExcludedWorkBuddy, sawIncompatibleWorkBuddy };
  }

  return { path: null, sawExcludedWorkBuddy, sawIncompatibleWorkBuddy };
}

function profile(providerId: CodeBuddyProviderId, displayName: string, defaultModel?: string): AcpCliProviderProfile {
  return {
    id: providerId,
    displayName,
    binary: CODEBUDDY_CLI_NAME,
    args: ['--acp'],
    approval: 'auto-allow',
    loadFailure: 'error',
    multiplexedSessionTransport: true,
    privacySafeErrors: true,
    ...(defaultModel ? { defaultModel } : {}),
    compact: {
      execution: 'slash-command',
      providerCommand: '/compact',
      verified: true,
      completion: 'command-result',
      cancellation: 'provider-cancel',
      reason: 'The official CodeBuddy CLI advertises /compact through its ACP command catalog.',
    },
  };
}

function configuredBinaryPath(config: ProviderConfig, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const direct = typeof config.binaryPath === 'string' ? config.binaryPath.trim() : '';
  if (direct) return direct;
  const configured = env[CODEBUDDY_CLI_PATH_ENVIRONMENT_VARIABLE]?.trim();
  return configured || undefined;
}

function makeCodeBuddyUnavailableConfigError(region: CodeBuddyRegion, liteWbOnly: boolean): {
  code: typeof PROVIDER_ERROR_CODES.CONFIG_ERROR;
  message: string;
  recoverable: false;
} {
  if (region === CODEBUDDY_REGIONS.CHINA) {
    return {
      code: PROVIDER_ERROR_CODES.CONFIG_ERROR,
      message: liteWbOnly
        ? 'CodeBuddy China CLI is unavailable: WorkBuddy bundled CLI does not support ACP (lite-wb only). Install the standalone codebuddy CLI and authenticate, then retry.'
        : 'CodeBuddy China CLI is unavailable: WorkBuddy bundled CLI cannot be launched for ACP. Install the standalone codebuddy CLI and authenticate, then retry.',
      recoverable: false,
    };
  }
  return {
    code: PROVIDER_ERROR_CODES.CONFIG_ERROR,
    message: 'CodeBuddy International CLI is unavailable: WorkBuddy bundled CLI cannot be used for CodeBuddy International. Install the standalone codebuddy CLI and authenticate, then retry.',
    recoverable: false,
  };
}

export function resolveCodeBuddyBinaryPath(
  region: CodeBuddyRegion,
  config: ProviderConfig,
  deps?: CodeBuddyBinaryResolutionDeps,
): string {
  const effective = deps ?? discoveryDepsOverride;
  const env = effective?.env ?? process.env;
  const configured = configuredBinaryPath(config, env);
  if (configured) return configured;

  // The China WorkBuddy desktop login is intentionally separate from the
  // international standalone CLI login. Prefer its bundled CLI only for the
  // China provider when it carries a full ACP bundle and is directly launchable
  // (WorkBuddy 2.185.0+ lite-wb-only bundles cannot run `--acp` and must fall
  // back to standalone; Windows extensionless scripts must not hijack `.exe`).
  const workbuddy = region === CODEBUDDY_REGIONS.CHINA
    ? inspectBundledWorkBuddyCliSync(effective)
    : undefined;
  if (workbuddy?.status === 'acp_ready') return workbuddy.path;

  const standalone = resolveStandaloneCodeBuddyCliSync(effective);
  if (standalone.path) return standalone.path;

  // Never fall back to bare `'codebuddy'` when only an incompatible or excluded
  // WorkBuddy launcher was found: `spawn('codebuddy')` would re-resolve PATH
  // and crash inside WorkBuddy (or violate International isolation) instead of
  // failing pre-spawn with a clear CONFIG_ERROR.
  if (workbuddy?.status === 'incompatible_lite_wb' || standalone.sawIncompatibleWorkBuddy) {
    throw makeCodeBuddyUnavailableConfigError(region, true);
  }
  if (standalone.sawExcludedWorkBuddy) {
    throw makeCodeBuddyUnavailableConfigError(region, false);
  }
  return CODEBUDDY_CLI_NAME;
}

function isCliUnavailableOrConfigError(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('code' in error)) return false;
  const code = (error as { code?: unknown }).code;
  return code === PROVIDER_ERROR_CODES.CONFIG_ERROR || code === 'ENOENT';
}

abstract class CodeBuddyProvider extends KimiSdkProvider {
  private readonly streamableHttpServer: CodeBuddyStreamableHttpServer;
  private streamableHttpConfig: ProviderConfig | null = null;
  private streamableHttpFingerprint: AcpExecutableFingerprint | null = null;
  private fallbackExecutableFingerprint: AcpExecutableFingerprint | null = null;
  private fallbackStdioActive = false;
  private readonly multiplexedHooks: MultiplexedAcpServerHooks;

  protected constructor(
    providerId: CodeBuddyProviderId,
    displayName: string,
    private readonly region: CodeBuddyRegion,
    defaultModel?: string,
  ) {
    super(profile(providerId, displayName, defaultModel));
    this.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
    this.streamableHttpServer = new CodeBuddyStreamableHttpServer({
      resolveExecutable: () => {
        const cfg = this.streamableHttpConfig ?? {};
        return this.resolveAcpExecutableForHost(cfg, { refresh: true });
      },
      resolveEnv: () => {
        const cfg = this.streamableHttpConfig ?? {};
        return this.applyPinnedEnv(this.resolveEffectiveEnvForHost(cfg));
      },
      resolveCwd: () => this.resolveAcpSpawnCwdForHost(),
      platform: process.platform,
      loggerProvider: this.id,
      loggerDisplayName: displayName,
    });
    this.multiplexedHooks = {
      ensureServer: async (config, options) => {
        this.streamableHttpConfig = config;
        const resolved = this.resolveAcpExecutableForHost(config, { refresh: true });
        if (this.fallbackStdioActive) {
          const upgraded = Boolean(
            options?.refreshExecutable
            && this.fallbackExecutableFingerprint
            && this.hasExecutableFingerprintChangedForHost(this.fallbackExecutableFingerprint),
          );
          if (!upgraded) {
            return false;
          }
          // Caller (recycleSharedAcpServer) has already torn down the old stdio
          // process; only now re-probe streamable-http on the upgraded binary.
          this.fallbackStdioActive = false;
          this.fallbackExecutableFingerprint = null;
        }
        try {
          await this.streamableHttpServer.start();
          this.streamableHttpFingerprint = this.captureExecutableFingerprintForHost(
            resolved.executable,
            resolved.prependArgs[0],
          );
          this.fallbackExecutableFingerprint = null;
          this.fallbackStdioActive = false;
          return true;
        } catch (err) {
          await this.streamableHttpServer.dispose().catch(() => {});
          if (err instanceof StreamableHttpUnsupportedError) {
            this.fallbackExecutableFingerprint = this.captureExecutableFingerprintForHost(
              resolved.executable,
              resolved.prependArgs[0],
            );
            this.fallbackStdioActive = true;
            return false;
          }
          throw err;
        }
      },
      openSessionStream: async (config) => {
        this.streamableHttpConfig = config;
        return this.streamableHttpServer.openSessionStream();
      },
      teardownServer: async () => {
        await this.streamableHttpServer.dispose();
      },
      isServerAlive: () => this.streamableHttpServer.isAlive(),
      getServerToken: () => this.streamableHttpServer.getServerToken(),
      getServerChild: () => this.streamableHttpServer.getChild(),
      getServerStderrTail: () => this.streamableHttpServer.getStderrTail(),
      hasServerExecutableChanged: () => (
        this.fallbackStdioActive
          ? Boolean(this.fallbackExecutableFingerprint && this.hasExecutableFingerprintChangedForHost(this.fallbackExecutableFingerprint))
          : this.hasExecutableFingerprintChangedForHost(this.streamableHttpFingerprint)
      ),
      getFallbackActive: () => this.fallbackStdioActive,
    };
  }

  protected override getMultiplexedTransport(): MultiplexedAcpServerHooks {
    return this.multiplexedHooks;
  }

  private applyPinnedEnv(
    env: Record<string, string | undefined>,
    platform: NodeJS.Platform = process.platform,
  ): Record<string, string | undefined> {
    // ACP submits an active-turn append as a second prompt. CodeBuddy's
    // deferred rich-queue mode accepts that prompt but does not drain it
    // through the ACP tool-continuation path. Its standard queue keeps the
    // documented "next" behavior and drains at the next model boundary.
    return applyCaseInsensitiveEnvEntries(
      env,
      {
        [CODEBUDDY_ENVIRONMENT_VARIABLE]: this.region,
        [CODEBUDDY_DEFERRED_QUEUE_ENVIRONMENT_VARIABLE]: 'false',
      },
      platform,
    );
  }

  protected override resolveEffectiveEnv(
    ...args: Parameters<KimiSdkProvider['resolveEffectiveEnv']>
  ): Record<string, string | undefined> {
    return this.applyPinnedEnv(super.resolveEffectiveEnv(...args));
  }

  override async connect(config: ProviderConfig): Promise<void> {
    const env = config.env && typeof config.env === 'object'
      ? config.env as Record<string, string>
      : {};
    const effectiveDeps: CodeBuddyBinaryResolutionDeps | undefined = discoveryDepsOverride
      ?? (config.env ? { env: mergeProcessEnv(process.env, env) } : undefined);
    try {
      await super.connect({
        ...config,
        binaryPath: resolveCodeBuddyBinaryPath(this.region, config, effectiveDeps),
        env: this.applyPinnedEnv(env, effectiveDeps?.platform),
      });
    } catch (error) {
      if (
        this.region === CODEBUDDY_REGIONS.CHINA
        && !configuredBinaryPath(config, effectiveDeps?.env ?? process.env)
        && isCliUnavailableOrConfigError(error)
        && inspectBundledWorkBuddyCliSync(effectiveDeps).status === 'incompatible_lite_wb'
      ) {
        throw makeCodeBuddyUnavailableConfigError(this.region, true);
      }
      throw error;
    }
  }

  protected override mapStartError(error: unknown, stderrTail: string): unknown {
    return this.mapExplicitCliStartAuthError(error, stderrTail);
  }

  notifyActiveDelegation(
    sessionId: string,
    notification: ProviderDelegationNotification,
  ): Promise<AgentDelegationNotificationResult> {
    return this.queueActiveAcpPrompt(sessionId, notification);
  }
}

export class CodeBuddyChinaProvider extends CodeBuddyProvider {
  constructor() {
    super(
      CODEBUDDY_PROVIDER_IDS.CHINA,
      'CodeBuddy China',
      CODEBUDDY_REGIONS.CHINA,
      CODEBUDDY_CHINA_DEFAULT_MODEL,
    );
  }
}

export class CodeBuddyInternationalProvider extends CodeBuddyProvider {
  constructor() {
    super(
      CODEBUDDY_PROVIDER_IDS.INTERNATIONAL,
      'CodeBuddy International',
      CODEBUDDY_REGIONS.INTERNATIONAL,
    );
  }
}
