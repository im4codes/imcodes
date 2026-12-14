import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { PROVIDER_ERROR_CODES, type ProviderConfig, type SessionConfig } from '../transport-provider.js';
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
import { KimiSdkProvider, type AcpCliProviderProfile } from './kimi-sdk.js';

const CODEBUDDY_CLI_NAME = 'codebuddy';
const WORKBUDDY_MACOS_CLI = '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy';
const CODEBUDDY_DEFERRED_QUEUE_ENVIRONMENT_VARIABLE = 'CODEBUDDY_CODE_MESSAGE_QUEUE_DEFERRED_DISPATCH';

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
  fileExists?: (filePath: string) => boolean;
  resolveRealPath?: (filePath: string) => string | undefined;
  listSubdirs?: (dirPath: string) => string[];
}

export type BundledWorkBuddyProbeResult =
  | { status: 'none' }
  | { status: 'acp_ready'; path: string }
  | { status: 'incompatible_lite_wb'; path: string };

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
  const localAppData = env.LOCALAPPDATA?.trim();
  if (!localAppData) return [];
  return [
    path.win32.join(localAppData, 'Programs', 'WorkBuddy'),
    path.win32.join(localAppData, 'WorkBuddy'),
  ];
}

function getWorkBuddyWindowsBinCandidatesForBase(baseDir: string): string[] {
  return [
    path.win32.join(baseDir, 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy.exe'),
    path.win32.join(baseDir, 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy'),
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
    out.push(...getWorkBuddyWindowsBinCandidatesForBase(path.win32.join(root, 'versions', ver)));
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
      const versionsDir = path.win32.join(root, 'versions');
      candidates.push(...buildWindowsWorkBuddyCandidatesWithVersions(root, listSubdirs(versionsDir)));
    }
    return candidates;
  }
  return [];
}

async function getWorkBuddyCliCandidatesAsync(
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
      const versionsDir = path.win32.join(root, 'versions');
      const versionDirNames = listSubdirs ? await listSubdirs(versionsDir) : [];
      candidates.push(...buildWindowsWorkBuddyCandidatesWithVersions(root, versionDirNames));
    }
    return candidates;
  }
  return [];
}

/**
 * Resolve all full ACP bundle entrypoints under `../dist/` relative to a
 * WorkBuddy `cli/bin/codebuddy(.exe)` launcher (and its resolved symlink target
 * when present). Never matches `codebuddy-lite-wb.mjs`.
 */
export function getWorkBuddyDistEntryCandidates(cliPath: string, resolvedPath?: string): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const addFromBinary = (targetPath: string) => {
    const p = pathModuleForTarget(targetPath);
    const binOrDistDir = p.dirname(targetPath);
    const distDirs = [p.join(p.dirname(binOrDistDir), 'dist')];
    if (p.basename(binOrDistDir).toLowerCase() === 'dist') {
      distDirs.unshift(binOrDistDir);
    }
    for (const distDir of distDirs) {
      for (const entry of WORKBUDDY_FULL_ACP_ENTRYPOINTS) {
        const full = p.join(distDir, entry);
        if (!seen.has(full)) {
          seen.add(full);
          candidates.push(full);
        }
      }
    }
  };
  addFromBinary(cliPath);
  if (resolvedPath && resolvedPath !== cliPath) {
    addFromBinary(resolvedPath);
  }
  return candidates;
}

export function inspectBundledWorkBuddyCliSync(deps?: CodeBuddyBinaryResolutionDeps): BundledWorkBuddyProbeResult {
  const effective = deps ?? discoveryDepsOverride;
  const platform = effective?.platform ?? process.platform;
  const env = effective?.env ?? process.env;
  const fileExists = effective?.fileExists ?? existsSync;
  const resolveRealPath = effective?.resolveRealPath
    ?? (effective?.fileExists ? undefined : defaultResolveRealPathSync);
  const listSubdirs = effective?.listSubdirs
    ?? (effective?.fileExists ? () => [] : defaultListSubdirsSync);

  let incompatiblePath: string | undefined;
  for (const candidate of getWorkBuddyCliCandidates(platform, env, listSubdirs)) {
    if (!fileExists(candidate)) continue;
    const resolved = resolveRealPath?.(candidate);
    const hasFullAcpBundle = getWorkBuddyDistEntryCandidates(candidate, resolved)
      .some((entry) => fileExists(entry));
    if (hasFullAcpBundle) {
      return { status: 'acp_ready', path: candidate };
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
}): Promise<BundledWorkBuddyProbeResult> {
  let incompatiblePath: string | undefined;
  const candidates = await getWorkBuddyCliCandidatesAsync(deps.platform, deps.env, deps.listSubdirs);
  for (const candidate of candidates) {
    if (!(await deps.isExecutableFile(candidate))) continue;
    const resolved = deps.resolveRealPath ? await deps.resolveRealPath(candidate) : undefined;
    const distEntries = getWorkBuddyDistEntryCandidates(candidate, resolved);
    let hasFullAcpBundle = false;
    for (const entry of distEntries) {
      if (await deps.fileExists(entry)) {
        hasFullAcpBundle = true;
        break;
      }
    }
    if (hasFullAcpBundle) {
      return { status: 'acp_ready', path: candidate };
    }
    incompatiblePath ??= candidate;
  }
  return incompatiblePath
    ? { status: 'incompatible_lite_wb', path: incompatiblePath }
    : { status: 'none' };
}

function profile(providerId: CodeBuddyProviderId, displayName: string): AcpCliProviderProfile {
  return {
    id: providerId,
    displayName,
    binary: CODEBUDDY_CLI_NAME,
    args: ['--acp'],
    approval: 'bridge',
    loadFailure: 'error',
    privacySafeErrors: true,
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

function installedUserCli(deps?: CodeBuddyBinaryResolutionDeps): string | undefined {
  const effective = deps ?? discoveryDepsOverride;
  const platform = effective?.platform ?? process.platform;
  const home = effective?.homeDir ?? homedir();
  const fileExists = effective?.fileExists ?? existsSync;
  const p = platform === 'win32' ? path.win32 : path.posix;
  const name = platform === 'win32' ? 'codebuddy.exe' : CODEBUDDY_CLI_NAME;
  const candidate = p.join(home, '.local', 'bin', name);
  return fileExists(candidate) ? candidate : undefined;
}

export function resolveCodeBuddyBinaryPath(
  region: CodeBuddyRegion,
  config: ProviderConfig,
  deps?: CodeBuddyBinaryResolutionDeps,
): string {
  const effective = deps ?? discoveryDepsOverride;
  const configured = configuredBinaryPath(config, effective?.env ?? process.env);
  if (configured) return configured;
  // The China WorkBuddy desktop login is intentionally separate from the
  // international standalone CLI login. Prefer its bundled CLI only for the
  // China provider when it carries a full ACP bundle (WorkBuddy 2.185.0+
  // lite-wb-only bundles cannot run `--acp` and must fall back to standalone).
  if (region === CODEBUDDY_REGIONS.CHINA) {
    const workbuddy = inspectBundledWorkBuddyCliSync(effective);
    if (workbuddy.status === 'acp_ready') return workbuddy.path;
  }
  return installedUserCli(effective) ?? CODEBUDDY_CLI_NAME;
}

function isCliUnavailableOrConfigError(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('code' in error)) return false;
  const code = (error as { code?: unknown }).code;
  return code === PROVIDER_ERROR_CODES.CONFIG_ERROR || code === 'ENOENT';
}

abstract class CodeBuddyProvider extends KimiSdkProvider {
  protected constructor(
    providerId: CodeBuddyProviderId,
    displayName: string,
    private readonly region: CodeBuddyRegion,
    private readonly defaultModel?: string,
  ) {
    super(profile(providerId, displayName));
    this.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
  }

  override async connect(config: ProviderConfig): Promise<void> {
    const env = config.env && typeof config.env === 'object'
      ? config.env as Record<string, string>
      : {};
    const effectiveDeps = discoveryDepsOverride;
    try {
      await super.connect({
        ...config,
        binaryPath: resolveCodeBuddyBinaryPath(this.region, config, effectiveDeps),
        env: {
          ...env,
          [CODEBUDDY_ENVIRONMENT_VARIABLE]: this.region,
          // ACP submits an active-turn append as a second prompt. CodeBuddy's
          // deferred rich-queue mode accepts that prompt but does not drain it
          // through the ACP tool-continuation path. Its standard queue keeps the
          // documented "next" behavior and drains at the next model boundary.
          [CODEBUDDY_DEFERRED_QUEUE_ENVIRONMENT_VARIABLE]: 'false',
        },
      });
    } catch (error) {
      if (
        this.region === CODEBUDDY_REGIONS.CHINA
        && !configuredBinaryPath(config, effectiveDeps?.env ?? process.env)
        && isCliUnavailableOrConfigError(error)
        && inspectBundledWorkBuddyCliSync(effectiveDeps).status === 'incompatible_lite_wb'
      ) {
        throw {
          code: PROVIDER_ERROR_CODES.CONFIG_ERROR,
          message: 'CodeBuddy China CLI is unavailable: WorkBuddy bundled CLI does not support ACP (lite-wb only). Install the standalone codebuddy CLI and authenticate, then retry.',
          recoverable: false,
        };
      }
      throw error;
    }
  }

  override createSession(config: SessionConfig): Promise<string> {
    return super.createSession({
      ...config,
      agentId: config.agentId ?? this.defaultModel,
    });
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
