import { lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { EnvConfig } from '../env.js';
import { CONTROLLED_NODE_OS_WIN } from '../../../shared/controlled-node-artifacts.js';
import { DAEMON_UPGRADE_TARGET_LATEST } from '../../../shared/daemon-upgrade.js';
import { compareImcodesVersions, parseImcodesVersion } from '../../../shared/imcodes-version.js';
import { NODE_ROLE } from '../../../shared/remote-exec.js';

export const WINDOWS_TRANSITION_SUBDIR = 'windows-transition';
export const WINDOWS_TRANSITION_UNAVAILABLE_ERROR = 'transitional_artifact_unavailable';

export interface WindowsTransitionConfig {
  enabled: boolean;
  configInvalid: boolean;
  minVersion: string | null;
  artifactDirOverride: string | null;
  r2Prefix: string | null;
  githubTag: string | null;
}

export interface WindowsTransitionDecision {
  required: boolean;
  configInvalid: boolean;
  minVersion: string | null;
}

export function isWindowsControlledNodeOs(rawOs: string | null | undefined): boolean {
  if (typeof rawOs !== 'string') return false;
  const normalized = rawOs.trim().toLowerCase();
  return normalized === CONTROLLED_NODE_OS_WIN || normalized === 'win32';
}

export function parseWindowsTransitionConfig(
  env: Record<string, string | undefined> = process.env,
): WindowsTransitionConfig {
  const rawMin = env.IMCODES_WINDOWS_TRANSITION_MIN_VERSION?.trim() ?? '';
  if (!rawMin) {
    return {
      enabled: false,
      configInvalid: false,
      minVersion: null,
      artifactDirOverride: null,
      r2Prefix: null,
      githubTag: null,
    };
  }
  const artifactDirOverride = env.IMCODES_WINDOWS_TRANSITION_ARTIFACT_DIR?.trim() || null;
  const r2Prefix = env.IMCODES_WINDOWS_TRANSITION_R2_PREFIX?.trim() || null;
  const githubTag = env.IMCODES_WINDOWS_TRANSITION_GITHUB_TAG?.trim() || null;

  if (rawMin === DAEMON_UPGRADE_TARGET_LATEST || parseImcodesVersion(rawMin) === null) {
    return {
      enabled: true,
      configInvalid: true,
      minVersion: null,
      artifactDirOverride,
      r2Prefix,
      githubTag,
    };
  }
  return {
    enabled: true,
    configInvalid: false,
    minVersion: rawMin,
    artifactDirOverride,
    r2Prefix,
    githubTag,
  };
}

export function hasWindowsControlledNodeTransitionConfig(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return parseWindowsTransitionConfig(env).enabled;
}

/**
 * Determine whether a node MUST be routed strictly to the archived Step 1
 * transitional Windows release rather than `latest`.
 *
 * Fail-closed rules:
 * - Only applies when `IMCODES_WINDOWS_TRANSITION_MIN_VERSION` is configured.
 * - Scoped strictly to `controlled` Windows nodes (`node_role === 'controlled'`
 *   and OS `win` / `win32`).
 * - Missing, empty, or unparseable `daemonVersion`, or `daemonVersion < minVersion`,
 *   or an invalid configured threshold MUST return `required: true`.
 */
export function evaluateWindowsControlledNodeTransition(
  input: {
    nodeRole?: string | null;
    os?: string | null;
    daemonVersion?: string | null;
  },
  env: Record<string, string | undefined> = process.env,
): WindowsTransitionDecision {
  const config = parseWindowsTransitionConfig(env);
  if (!config.enabled) {
    return { required: false, configInvalid: false, minVersion: null };
  }
  if (input.nodeRole !== NODE_ROLE.CONTROLLED || !isWindowsControlledNodeOs(input.os)) {
    return { required: false, configInvalid: false, minVersion: config.minVersion };
  }
  if (config.configInvalid || !config.minVersion) {
    return { required: true, configInvalid: true, minVersion: null };
  }
  const rawVersion = typeof input.daemonVersion === 'string' ? input.daemonVersion.trim() : '';
  if (!rawVersion) {
    return { required: true, configInvalid: false, minVersion: config.minVersion };
  }
  const compared = compareImcodesVersions(rawVersion, config.minVersion);
  if (compared === null || compared < 0) {
    return { required: true, configInvalid: false, minVersion: config.minVersion };
  }
  return { required: false, configInvalid: false, minVersion: config.minVersion };
}

export async function resolveWindowsTransitionArtifactDir(
  mainArtifactDir?: string | null,
  env: Record<string, string | undefined> = process.env,
): Promise<string | null> {
  const config = parseWindowsTransitionConfig(env);
  if (!config.enabled || config.configInvalid) return null;
  const trimmedMain = mainArtifactDir?.trim() || '';
  const candidate = config.artifactDirOverride || (trimmedMain ? join(trimmedMain, WINDOWS_TRANSITION_SUBDIR) : '');
  if (!candidate) return null;
  if (trimmedMain && resolve(candidate) === resolve(trimmedMain)) {
    // Never allow transitional routing to point back at the `latest` artifact dir.
    return null;
  }
  try {
    const stat = await lstat(candidate);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    return candidate;
  } catch {
    return null;
  }
}

export function isValidTransitionalReleaseVersion(
  version: string | null | undefined,
  minVersion: string | null | undefined,
): boolean {
  if (!version || !minVersion) return false;
  const trimmed = version.trim();
  if (!trimmed || trimmed === DAEMON_UPGRADE_TARGET_LATEST) return false;
  if (parseImcodesVersion(trimmed) === null) return false;
  const cmp = compareImcodesVersions(trimmed, minVersion);
  return cmp !== null && cmp >= 0;
}

/**
 * Build an isolated distribution env for transitional redirects so they can
 * never target mutable `latest` R2 channel manifests or the `latest` GitHub tag.
 */
export function buildWindowsTransitionDistributionEnv(
  baseEnv: Partial<EnvConfig>,
  transitionVersion: string | undefined,
  env: Record<string, string | undefined> = process.env,
): Partial<EnvConfig> {
  const config = parseWindowsTransitionConfig(env);
  const pinnedVersion = transitionVersion?.trim() || '';
  const resolvedTag = config.githubTag
    || (pinnedVersion && pinnedVersion !== DAEMON_UPGRADE_TARGET_LATEST && parseImcodesVersion(pinnedVersion) !== null
      ? `controlled-node-v${pinnedVersion}`
      : undefined);
  return {
    ...baseEnv,
    USE_R2_ARTIFACT: config.r2Prefix ? baseEnv.USE_R2_ARTIFACT : 'false',
    CONTROLLED_NODE_ARTIFACT_R2_PREFIX: config.r2Prefix ?? undefined,
    CONTROLLED_NODE_ARTIFACT_GITHUB_TAG: resolvedTag,
    ...(resolvedTag ? {} : { CONTROLLED_NODE_ARTIFACT_GITHUB_REPO: undefined }),
  };
}
