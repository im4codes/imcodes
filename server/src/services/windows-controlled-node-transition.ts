import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, type FileHandle } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { EnvConfig } from '../env.js';
import type { ControlledNodeAbiProfile } from '../../../shared/controlled-node-abi.js';
import {
  CONTROLLED_NODE_ARTIFACT_ASSETS,
  CONTROLLED_NODE_OS_LINUX,
  CONTROLLED_NODE_OS_MAC,
  CONTROLLED_NODE_OS_WIN,
  controlledNodeComputerUseHelperFilename,
  controlledNodeReleaseArtifactEntryKey,
  type ControlledNodeOs,
} from '../../../shared/controlled-node-artifacts.js';
import { DAEMON_UPGRADE_TARGET_LATEST } from '../../../shared/daemon-upgrade.js';
import {
  DESKTOP_RELEASE_MANIFEST_FILENAME,
  desktopReleaseTargetManifestFilename,
  validateDesktopReleaseManifest,
  type DesktopReleaseManifest,
} from '../../../shared/desktop-release-manifest.js';
import { compareImcodesVersions, parseImcodesVersion } from '../../../shared/imcodes-version.js';
import {
  REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME,
  REMOTE_DESKTOP_WORKER_FILENAME,
  REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX,
  validateRemoteDesktopWorkerManifest,
} from '../../../shared/remote-desktop-worker.js';
import { NODE_ROLE } from '../../../shared/remote-exec.js';
import windowsTransitionRelease from '../../../shared/windows-transition-release.json' with { type: 'json' };
import { loadReleaseArtifactsManifest } from './controlled-node-artifact-distribution.js';

export const WINDOWS_TRANSITION_SUBDIR = 'windows-transition';
export const WINDOWS_TRANSITION_UNAVAILABLE_ERROR = 'transitional_artifact_unavailable';
export const DEFAULT_WINDOWS_TRANSITION_RELEASE = windowsTransitionRelease;
const WINDOWS_TRANSITION_DISABLED_VALUES = new Set(['off', 'false', 'disabled', 'none']);
const SHA256_RE = /^[0-9a-f]{64}$/i;
const MAX_SMALL_MANIFEST_BYTES = 1024 * 1024;
const FORBIDDEN_TRANSITION_R2_PREFIX_SEGMENTS = new Set(['master', 'dev', 'latest']);

export interface WindowsTransitionConfig {
  enabled: boolean;
  configInvalid: boolean;
  minVersion: string | null;
  targetVersion: string | null;
  artifactDirOverride: string | null;
  r2Prefix: string | null;
  githubTag: string | null;
}

export interface WindowsTransitionDecision {
  required: boolean;
  configInvalid: boolean;
  minVersion: string | null;
  targetVersion: string | null;
}

export interface WindowsTransitionalBundleComponentMeta {
  sha256: string;
  sizeBytes: number;
  version: string;
  authenticodeSignerSha256?: string;
}

export interface VerifiedWindowsTransitionalBundle {
  version: string;
  node: WindowsTransitionalBundleComponentMeta;
  helper: WindowsTransitionalBundleComponentMeta;
  worker: WindowsTransitionalBundleComponentMeta;
  workerManifest: WindowsTransitionalBundleComponentMeta;
  virtualDisplay: WindowsTransitionalBundleComponentMeta;
  desktopManifest: WindowsTransitionalBundleComponentMeta;
}

export function normalizeControlledNodeOsAlias(rawOs: string | null | undefined): ControlledNodeOs | null {
  if (typeof rawOs !== 'string') return null;
  const normalized = rawOs.trim().toLowerCase();
  if (normalized === CONTROLLED_NODE_OS_WIN || normalized === 'win32') return CONTROLLED_NODE_OS_WIN;
  if (normalized === CONTROLLED_NODE_OS_MAC || normalized === 'darwin') return CONTROLLED_NODE_OS_MAC;
  if (normalized === CONTROLLED_NODE_OS_LINUX) return CONTROLLED_NODE_OS_LINUX;
  return null;
}

export function isWindowsControlledNodeOs(rawOs: string | null | undefined): boolean {
  return normalizeControlledNodeOsAlias(rawOs) === CONTROLLED_NODE_OS_WIN;
}

export type ControlledNodeTransitionVersionAuthority =
  | { kind: 'version'; daemonVersion: string | null | undefined }
  | { kind: 'retry_unavailable'; reason: string };

/**
 * Resolve the authoritative daemon version (or fail-closed retryable unavailability)
 * for Windows transition routing across HTTP download and upgrade routes.
 *
 * When transition gating is active for a Windows controlled node:
 *  - Only a connected local `WsBridge` whose auth version sync has committed to DB
 *    (`isDaemonConnected() && !isControlledNodeTransitionVersionUnproven() && !isControlledNodeTransitionDbWritePending()`)
 *    may supply the connection's live `daemonVersion` to unlock `latest`.
 *  - Without a connected proven local bridge:
 *    - If DB version is missing/`< minVersion`/unparseable (and no active generation),
 *      or confirmed offline (`status !== 'online'` and no active generation), fail closed
 *      to `null` so the caller forces `V_transition`.
 *    - Otherwise (DB still online / active generation / `>= minVersion`, e.g. cross-pod
 *      replica, disconnect before offline write commits, or failed new-auth DB write over
 *      a prior-gen online row), fail closed with retryable `503` (`retry_unavailable`).
 */
export function resolveControlledNodeTransitionVersionAuthority(input: {
  liveBridge?: {
    isDaemonConnected?: () => boolean;
    getDaemonVersion?: () => string | null;
    isControlledNodeTransitionVersionConfirmed?: () => boolean;
    isControlledNodeTransitionVersionUnproven?: () => boolean;
    isControlledNodeTransitionDbWritePending?: () => boolean;
  } | null;
  dbRow: {
    node_role?: string | null;
    os?: string | null;
    daemon_version?: string | null;
    status?: string | null;
    last_heartbeat_at?: number | null;
    controlled_transition_auth_generation?: string | null;
  };
  env?: Record<string, string | undefined>;
}): ControlledNodeTransitionVersionAuthority {
  const env = input.env ?? process.env;
  const bridge = input.liveBridge;
  const isTransitionTarget = hasWindowsControlledNodeTransitionConfig(env)
    && input.dbRow.node_role === NODE_ROLE.CONTROLLED
    && isWindowsControlledNodeOs(input.dbRow.os);

  if (!isTransitionTarget) {
    return {
      kind: 'version',
      daemonVersion: bridge?.isDaemonConnected?.()
        ? (bridge.getDaemonVersion?.() ?? null)
        : input.dbRow.daemon_version,
    };
  }

  if (bridge?.isDaemonConnected?.()) {
    const hasPositiveConfirm = typeof bridge.isControlledNodeTransitionVersionConfirmed === 'function'
      ? bridge.isControlledNodeTransitionVersionConfirmed()
      : false;
    if (
      !hasPositiveConfirm
      || bridge.isControlledNodeTransitionVersionUnproven?.()
      || bridge.isControlledNodeTransitionDbWritePending?.()
    ) {
      return {
        kind: 'retry_unavailable',
        reason: WINDOWS_TRANSITION_UNAVAILABLE_ERROR,
      };
    }
    return {
      kind: 'version',
      daemonVersion: bridge.getDaemonVersion?.() ?? null,
    };
  }

  const config = parseWindowsTransitionConfig(env);
  if (config.configInvalid) {
    return { kind: 'version', daemonVersion: null };
  }

  const hasActiveGeneration = typeof input.dbRow.controlled_transition_auth_generation === 'string'
    && input.dbRow.controlled_transition_auth_generation.trim().length > 0;
  const isOnlineInDb = input.dbRow.status === 'online';
  const dbVersionComparison = typeof input.dbRow.daemon_version === 'string' && config.minVersion !== null
    ? compareImcodesVersions(input.dbRow.daemon_version, config.minVersion)
    : null;
  const dbAtLeastMinVersion = dbVersionComparison !== null && dbVersionComparison >= 0;

  if (!isOnlineInDb && !hasActiveGeneration) {
    return { kind: 'version', daemonVersion: null };
  }
  if (!dbAtLeastMinVersion && !hasActiveGeneration) {
    return { kind: 'version', daemonVersion: null };
  }

  return {
    kind: 'retry_unavailable',
    reason: WINDOWS_TRANSITION_UNAVAILABLE_ERROR,
  };
}

function isPinnedTransitionGitHubTag(tag: string, targetVersion: string): boolean {
  const trimmed = tag.trim();
  return trimmed === `controlled-node-v${targetVersion}` || trimmed === `v${targetVersion}`;
}

/**
 * Require the transitional R2 prefix to be a non-empty, version-pinned
 * namespace (`<ns>/<version|v<version>|controlled-node-v<version>>`) that cannot
 * overlap with the mutable regular release prefix or channel roots.
 */
function isPinnedTransitionR2Prefix(
  prefix: string,
  targetVersion: string,
  regularR2Prefix?: string,
): boolean {
  const clean = prefix.trim().replace(/^\/+|\/+$/g, '');
  if (!clean) return false;
  const segments = clean.split('/').filter(Boolean);
  if (segments.length === 0) return false;
  const firstSegLower = segments[0]!.toLowerCase();
  if (FORBIDDEN_TRANSITION_R2_PREFIX_SEGMENTS.has(firstSegLower)) return false;

  const cleanRegular = regularR2Prefix?.trim().replace(/^\/+|\/+$/g, '') ?? '';
  if (cleanRegular) {
    const cleanLower = clean.toLowerCase();
    const regularLower = cleanRegular.toLowerCase();
    if (
      cleanLower === regularLower
      || cleanLower.startsWith(`${regularLower}/master`)
      || cleanLower.startsWith(`${regularLower}/dev`)
      || regularLower.startsWith(`${cleanLower}/`)
    ) {
      return false;
    }
  }

  return segments.some(
    (seg) =>
      seg === targetVersion
      || seg === `v${targetVersion}`
      || seg === `controlled-node-v${targetVersion}`,
  );
}

export function parseWindowsTransitionConfig(
  env: Record<string, string | undefined> = process.env,
): WindowsTransitionConfig {
  const rawMin = env.IMCODES_WINDOWS_TRANSITION_MIN_VERSION?.trim() ?? '';
  if (rawMin && WINDOWS_TRANSITION_DISABLED_VALUES.has(rawMin.toLowerCase())) {
    return {
      enabled: false,
      configInvalid: false,
      minVersion: null,
      targetVersion: null,
      artifactDirOverride: null,
      r2Prefix: null,
      githubTag: null,
    };
  }
  const effectiveMin = rawMin || windowsTransitionRelease.minVersion;
  const rawTarget = env.IMCODES_WINDOWS_TRANSITION_TARGET_VERSION?.trim() ?? '';
  const artifactDirOverride = env.IMCODES_WINDOWS_TRANSITION_ARTIFACT_DIR?.trim() || null;
  const rawR2Prefix = env.IMCODES_WINDOWS_TRANSITION_R2_PREFIX?.trim() ?? '';
  const rawGithubTag = env.IMCODES_WINDOWS_TRANSITION_GITHUB_TAG?.trim() ?? '';

  if (effectiveMin === DAEMON_UPGRADE_TARGET_LATEST || parseImcodesVersion(effectiveMin) === null) {
    return {
      enabled: true,
      configInvalid: true,
      minVersion: null,
      targetVersion: null,
      artifactDirOverride,
      r2Prefix: rawR2Prefix || null,
      githubTag: rawGithubTag || null,
    };
  }

  const targetVersion = rawTarget || (rawMin ? effectiveMin : windowsTransitionRelease.targetVersion);
  const targetCmp = targetVersion === DAEMON_UPGRADE_TARGET_LATEST
    ? null
    : compareImcodesVersions(targetVersion, effectiveMin);
  if (targetCmp === null || targetCmp < 0) {
    return {
      enabled: true,
      configInvalid: true,
      minVersion: null,
      targetVersion: null,
      artifactDirOverride,
      r2Prefix: rawR2Prefix || null,
      githubTag: rawGithubTag || null,
    };
  }

  // Only inherit the pinned 2026.12.9584-dev.8136 R2 prefix / GitHub tag defaults when
  // minVersion and targetVersion still resolve to the pinned built-in transitional release.
  const usingBuiltInRelease =
    effectiveMin === windowsTransitionRelease.minVersion
    && targetVersion === windowsTransitionRelease.targetVersion;
  const r2Prefix = rawR2Prefix
    ? (WINDOWS_TRANSITION_DISABLED_VALUES.has(rawR2Prefix.toLowerCase()) ? null : rawR2Prefix)
    : (usingBuiltInRelease ? windowsTransitionRelease.r2Prefix : null);
  const githubTag = rawGithubTag
    ? (WINDOWS_TRANSITION_DISABLED_VALUES.has(rawGithubTag.toLowerCase()) ? null : rawGithubTag)
    : (usingBuiltInRelease ? windowsTransitionRelease.githubTag : null);

  return {
    enabled: true,
    configInvalid: false,
    minVersion: effectiveMin,
    targetVersion,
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
 * - Enabled by default for the built-in transitional release unless
 *   `IMCODES_WINDOWS_TRANSITION_MIN_VERSION` is explicitly set to `off`/`false`/`disabled`/`none`.
 * - Scoped strictly to `controlled` Windows nodes (`node_role === 'controlled'`
 *   and OS `win` / `win32`).
 * - Missing, empty, or unparseable `daemonVersion`, or `daemonVersion < minVersion`,
 *   or an invalid configured threshold/target MUST return `required: true`.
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
    return { required: false, configInvalid: false, minVersion: null, targetVersion: null };
  }
  if (input.nodeRole !== NODE_ROLE.CONTROLLED || !isWindowsControlledNodeOs(input.os)) {
    return {
      required: false,
      configInvalid: false,
      minVersion: config.minVersion,
      targetVersion: config.targetVersion,
    };
  }
  if (config.configInvalid || !config.minVersion || !config.targetVersion) {
    return { required: true, configInvalid: true, minVersion: null, targetVersion: null };
  }
  const rawVersion = typeof input.daemonVersion === 'string' ? input.daemonVersion.trim() : '';
  if (!rawVersion) {
    return {
      required: true,
      configInvalid: false,
      minVersion: config.minVersion,
      targetVersion: config.targetVersion,
    };
  }
  const compared = compareImcodesVersions(rawVersion, config.minVersion);
  if (compared === null || compared < 0) {
    return {
      required: true,
      configInvalid: false,
      minVersion: config.minVersion,
      targetVersion: config.targetVersion,
    };
  }
  return {
    required: false,
    configInvalid: false,
    minVersion: config.minVersion,
    targetVersion: config.targetVersion,
  };
}

export async function resolveWindowsTransitionArtifactDir(
  mainArtifactDir?: string | null,
  env: Record<string, string | undefined> = process.env,
): Promise<string | null> {
  const config = parseWindowsTransitionConfig(env);
  if (!config.enabled || config.configInvalid) return null;
  const trimmedMain = mainArtifactDir?.trim() || '';
  const candidate = config.artifactDirOverride || (trimmedMain ? join(mainArtifactDir!.trim(), WINDOWS_TRANSITION_SUBDIR) : '');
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

/**
 * Validate that a transitional artifact/release version matches the exact
 * pinned Step 1 `V_transition` (never a newer `latest` release like `0.3.0`).
 */
export function isValidTransitionalReleaseVersion(
  version: string | null | undefined,
  pinnedTargetVersion: string | null | undefined,
): boolean {
  if (!version || !pinnedTargetVersion) return false;
  const trimmed = version.trim();
  const pinned = pinnedTargetVersion.trim();
  if (!trimmed || !pinned || trimmed === DAEMON_UPGRADE_TARGET_LATEST || pinned === DAEMON_UPGRADE_TARGET_LATEST) {
    return false;
  }
  if (parseImcodesVersion(trimmed) === null || parseImcodesVersion(pinned) === null) {
    return false;
  }
  return trimmed === pinned && compareImcodesVersions(trimmed, pinned) === 0;
}

/**
 * Build an isolated distribution env for transitional redirects so they can
 * never target mutable `latest` R2 channel manifests or non-transition GitHub tags.
 * Wrong/unpinned GitHub tags or overlapping/unversioned R2 prefixes disable external
 * redirects so only the verified local transitional archive may serve as fallback.
 */
export function buildWindowsTransitionDistributionEnv(
  baseEnv: Partial<EnvConfig>,
  transitionVersion: string | undefined,
  env: Record<string, string | undefined> = process.env,
): Partial<EnvConfig> {
  const config = parseWindowsTransitionConfig(env);
  const pinnedVersion = config.targetVersion && isValidTransitionalReleaseVersion(transitionVersion, config.targetVersion)
    ? config.targetVersion
    : '';
  const regularR2Prefix = baseEnv.CONTROLLED_NODE_ARTIFACT_R2_PREFIX ?? env.CONTROLLED_NODE_ARTIFACT_R2_PREFIX;
  const cleanRegular = regularR2Prefix?.trim().replace(/^\/+|\/+$/g, '') ?? '';
  const explicitTransitionR2Prefix = env.IMCODES_WINDOWS_TRANSITION_R2_PREFIX?.trim() ?? '';
  let candidateR2Prefix = config.r2Prefix;
  if (
    !explicitTransitionR2Prefix
    && candidateR2Prefix === windowsTransitionRelease.r2Prefix
    && cleanRegular
    && !FORBIDDEN_TRANSITION_R2_PREFIX_SEGMENTS.has(cleanRegular.split('/')[0]!.toLowerCase())
    && !candidateR2Prefix.startsWith(`${cleanRegular}/`)
  ) {
    candidateR2Prefix = `${cleanRegular}/${candidateR2Prefix}`;
  }
  const validR2Prefix = candidateR2Prefix && pinnedVersion && isPinnedTransitionR2Prefix(candidateR2Prefix, pinnedVersion, regularR2Prefix)
    ? candidateR2Prefix
    : null;
  const rawGithubTag = env.IMCODES_WINDOWS_TRANSITION_GITHUB_TAG?.trim() ?? '';
  const explicitGithubDisabled = Boolean(
    rawGithubTag && WINDOWS_TRANSITION_DISABLED_VALUES.has(rawGithubTag.toLowerCase()),
  );
  const usingBuiltInRelease =
    config.minVersion === windowsTransitionRelease.minVersion
    && config.targetVersion === windowsTransitionRelease.targetVersion
    && pinnedVersion === windowsTransitionRelease.version;
  let resolvedTag: string | undefined;
  if (pinnedVersion && !explicitGithubDisabled) {
    if (config.githubTag) {
      resolvedTag = isPinnedTransitionGitHubTag(config.githubTag, pinnedVersion)
        ? config.githubTag
        : undefined;
    } else {
      resolvedTag = `controlled-node-v${pinnedVersion}`;
    }
  }
  const explicitGithubRepo = baseEnv.CONTROLLED_NODE_ARTIFACT_GITHUB_REPO?.trim()
    || env.CONTROLLED_NODE_ARTIFACT_GITHUB_REPO?.trim()
    || '';
  const resolvedGithubRepo = resolvedTag
    ? (explicitGithubRepo || (usingBuiltInRelease ? windowsTransitionRelease.githubRepo : undefined))
    : undefined;
  return {
    ...baseEnv,
    USE_R2_ARTIFACT: validR2Prefix ? baseEnv.USE_R2_ARTIFACT : 'false',
    CONTROLLED_NODE_ARTIFACT_R2_PREFIX: validR2Prefix ?? undefined,
    CONTROLLED_NODE_ARTIFACT_GITHUB_TAG: resolvedTag,
    CONTROLLED_NODE_ARTIFACT_GITHUB_REPO: resolvedGithubRepo,
  };
}

async function readPinnedFileDigest(
  filePath: string,
  maxBytes = Number.MAX_SAFE_INTEGER,
): Promise<{ ok: true; sizeBytes: number; sha256: string; bytes?: Buffer } | { ok: false }> {
  let handle: FileHandle | null = null;
  try {
    const pathStat = await lstat(filePath);
    if (!pathStat.isFile() || pathStat.isSymbolicLink() || pathStat.size <= 0 || pathStat.size > maxBytes) {
      return { ok: false };
    }
    const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
    handle = await open(filePath, fsConstants.O_RDONLY | noFollow);
    const fdStat = await handle.stat();
    if (!fdStat.isFile() || fdStat.size !== pathStat.size || fdStat.mtimeMs !== pathStat.mtimeMs || fdStat.ctimeMs !== pathStat.ctimeMs) {
      return { ok: false };
    }
    if (fdStat.size <= MAX_SMALL_MANIFEST_BYTES) {
      const bytes = await handle.readFile();
      if (bytes.length !== fdStat.size) return { ok: false };
      return {
        ok: true,
        sizeBytes: fdStat.size,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        bytes,
      };
    }
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(64 * 1024);
    let pos = 0;
    while (pos < fdStat.size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, fdStat.size - pos), pos);
      if (bytesRead <= 0) return { ok: false };
      hash.update(buffer.subarray(0, bytesRead));
      pos += bytesRead;
    }
    return { ok: true, sizeBytes: fdStat.size, sha256: hash.digest('hex') };
  } catch {
    return { ok: false };
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Single shared integrity verifier for the Step 1 Windows transitional bundle.
 * Compatible with `scripts/generate-controlled-node-manifest.mjs` output:
 *  - `release-artifacts-manifest.json` pinned to exact `targetVersion`
 *  - Matching `node` (`servedAbiProfile`), `computer-use-helper` (optional entry.version; always verified
 *    via digest/size + desktop manifest `open-computer-use` component), `remote-desktop-worker`,
 *    `remote-desktop-worker-manifest`, `remote-desktop-virtual-display`, and `desktop-release`
 *    manifest entries + on-disk digests + versions + Authenticode signer bindings.
 * Both WS availability checks and HTTP `/api/enroll/v2/node-artifact` invoke this verifier so neither
 * partial bundles, swapped helpers/worker manifests/virtual displays, nor unverified manifests pass.
 */
export async function verifyWindowsTransitionalBundle(
  transitionDir: string,
  targetVersion: string,
  nodeDescriptor: {
    abiProfile: ControlledNodeAbiProfile;
    version: string;
    sha256: string;
    sizeBytes: number;
    authenticodeSignerSha256?: string;
  },
): Promise<{ ok: true; bundle: VerifiedWindowsTransitionalBundle } | { ok: false; reason: typeof WINDOWS_TRANSITION_UNAVAILABLE_ERROR }> {
  const fail = (): { ok: false; reason: typeof WINDOWS_TRANSITION_UNAVAILABLE_ERROR } => ({
    ok: false,
    reason: WINDOWS_TRANSITION_UNAVAILABLE_ERROR,
  });

  if (!isValidTransitionalReleaseVersion(nodeDescriptor.version, targetVersion)) return fail();
  if (!nodeDescriptor.authenticodeSignerSha256 || !SHA256_RE.test(nodeDescriptor.authenticodeSignerSha256)) {
    return fail();
  }
  const nodeSigner = nodeDescriptor.authenticodeSignerSha256.toLowerCase();

  const manifest = await loadReleaseArtifactsManifest(transitionDir);
  if (!manifest || !isValidTransitionalReleaseVersion(manifest.version, targetVersion)) return fail();

  const nodeKey = controlledNodeReleaseArtifactEntryKey({
    asset: CONTROLLED_NODE_ARTIFACT_ASSETS.NODE,
    os: CONTROLLED_NODE_OS_WIN,
    arch: 'x64',
    abiProfile: nodeDescriptor.abiProfile,
  });
  const helperKey = controlledNodeReleaseArtifactEntryKey({
    asset: CONTROLLED_NODE_ARTIFACT_ASSETS.COMPUTER_USE_HELPER,
    os: CONTROLLED_NODE_OS_WIN,
    arch: 'x64',
  });
  const workerKey = controlledNodeReleaseArtifactEntryKey({
    asset: CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER,
    os: CONTROLLED_NODE_OS_WIN,
    arch: 'x64',
  });
  const workerManifestKey = controlledNodeReleaseArtifactEntryKey({
    asset: CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER_MANIFEST,
    os: CONTROLLED_NODE_OS_WIN,
    arch: 'x64',
  });
  const virtualDisplayKey = controlledNodeReleaseArtifactEntryKey({
    asset: CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_VIRTUAL_DISPLAY,
    os: CONTROLLED_NODE_OS_WIN,
    arch: 'x64',
  });
  const desktopKeyScoped = controlledNodeReleaseArtifactEntryKey({
    asset: CONTROLLED_NODE_ARTIFACT_ASSETS.DESKTOP_RELEASE_MANIFEST,
    os: CONTROLLED_NODE_OS_WIN,
    arch: 'x64',
  });
  const desktopKeyGlobal = controlledNodeReleaseArtifactEntryKey({
    asset: CONTROLLED_NODE_ARTIFACT_ASSETS.DESKTOP_RELEASE_MANIFEST,
  });

  const nodeEntry = manifest.artifacts[nodeKey];
  const helperEntry = manifest.artifacts[helperKey];
  const workerEntry = manifest.artifacts[workerKey];
  const workerManifestEntry = manifest.artifacts[workerManifestKey];
  const virtualDisplayEntry = manifest.artifacts[virtualDisplayKey];
  if (!nodeEntry || !helperEntry || !workerEntry || !workerManifestEntry || !virtualDisplayEntry) {
    return fail();
  }

  if (
    !isValidTransitionalReleaseVersion(nodeEntry.version, targetVersion)
    || nodeEntry.sha256 !== nodeDescriptor.sha256.toLowerCase()
    || nodeEntry.sizeBytes !== nodeDescriptor.sizeBytes
    || !nodeEntry.authenticodeSignerSha256
    || nodeEntry.authenticodeSignerSha256 !== nodeSigner
  ) {
    return fail();
  }
  // `scripts/generate-controlled-node-manifest.mjs` omits `entry.version` on computer-use-helper;
  // validate it when explicitly present, while always verifying parent manifest + desktop component + digest.
  if (helperEntry.version !== undefined && !isValidTransitionalReleaseVersion(helperEntry.version, targetVersion)) {
    return fail();
  }
  if (!isValidTransitionalReleaseVersion(workerEntry.version, targetVersion)) return fail();
  if (!isValidTransitionalReleaseVersion(workerManifestEntry.version, targetVersion)) return fail();
  if (!isValidTransitionalReleaseVersion(virtualDisplayEntry.version, targetVersion)) return fail();

  // Verify on-disk computer-use-helper against release-artifacts-manifest.json
  const helperPath = join(
    transitionDir,
    'computer-use-helper',
    'win32-x64',
    controlledNodeComputerUseHelperFilename(CONTROLLED_NODE_OS_WIN),
  );
  const helperDigest = await readPinnedFileDigest(helperPath);
  if (
    !helperDigest.ok
    || helperDigest.sha256 !== helperEntry.sha256
    || helperDigest.sizeBytes !== helperEntry.sizeBytes
  ) {
    return fail();
  }

  // Verify on-disk remote-desktop-worker + worker manifest + virtual display archive against release entries
  const workerDir = join(transitionDir, 'remote-desktop-worker', 'win32-x64');
  const workerManifestPath = join(
    workerDir,
    `${REMOTE_DESKTOP_WORKER_FILENAME}${REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}`,
  );
  const workerManifestDigest = await readPinnedFileDigest(workerManifestPath, 64 * 1024);
  if (
    !workerManifestDigest.ok
    || !workerManifestDigest.bytes
    || workerManifestDigest.sha256 !== workerManifestEntry.sha256
    || workerManifestDigest.sizeBytes !== workerManifestEntry.sizeBytes
  ) {
    return fail();
  }
  let workerManifest;
  try {
    workerManifest = validateRemoteDesktopWorkerManifest(JSON.parse(workerManifestDigest.bytes.toString('utf8')));
  } catch {
    return fail();
  }
  if (!workerManifest || !isValidTransitionalReleaseVersion(workerManifest.workerVersion, targetVersion)) {
    return fail();
  }
  if (
    workerManifest.sha256 !== workerEntry.sha256
    || workerManifest.size !== workerEntry.sizeBytes
    || (workerEntry.authenticodeSignerSha256
      && workerManifest.authenticodeSignerSha256 !== workerEntry.authenticodeSignerSha256)
    || (workerManifestEntry.authenticodeSignerSha256
      && workerManifest.authenticodeSignerSha256 !== workerManifestEntry.authenticodeSignerSha256)
  ) {
    return fail();
  }
  const workerBinDigest = await readPinnedFileDigest(join(workerDir, REMOTE_DESKTOP_WORKER_FILENAME));
  if (
    !workerBinDigest.ok
    || workerBinDigest.sha256 !== workerEntry.sha256
    || workerBinDigest.sizeBytes !== workerEntry.sizeBytes
  ) {
    return fail();
  }
  const vdDigest = await readPinnedFileDigest(join(workerDir, REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME));
  if (
    !vdDigest.ok
    || vdDigest.sha256 !== virtualDisplayEntry.sha256
    || vdDigest.sizeBytes !== virtualDisplayEntry.sizeBytes
    || vdDigest.sha256 !== workerManifest.virtualDisplay.sha256
    || vdDigest.sizeBytes !== workerManifest.virtualDisplay.size
  ) {
    return fail();
  }

  // Verify the exact desktop-release manifest file `openDesktopReleaseManifestArtifact` opens (`win32-x64` target first, else global).
  let desktopDigest = await readPinnedFileDigest(
    join(transitionDir, desktopReleaseTargetManifestFilename('win32-x64')),
    MAX_SMALL_MANIFEST_BYTES,
  );
  let desktopEntry = manifest.artifacts[desktopKeyScoped];
  if (!desktopDigest.ok) {
    desktopDigest = await readPinnedFileDigest(
      join(transitionDir, DESKTOP_RELEASE_MANIFEST_FILENAME),
      MAX_SMALL_MANIFEST_BYTES,
    );
    desktopEntry = manifest.artifacts[desktopKeyGlobal];
  }
  if (
    !desktopEntry
    || !isValidTransitionalReleaseVersion(desktopEntry.version, targetVersion)
    || !desktopDigest.ok
    || !desktopDigest.bytes
    || desktopDigest.sha256 !== desktopEntry.sha256
    || desktopDigest.sizeBytes !== desktopEntry.sizeBytes
  ) {
    return fail();
  }
  let desktopManifest: DesktopReleaseManifest;
  try {
    desktopManifest = validateDesktopReleaseManifest(JSON.parse(desktopDigest.bytes.toString('utf8')));
  } catch {
    return fail();
  }
  if (!isValidTransitionalReleaseVersion(desktopManifest.releaseVersion, targetVersion)) {
    return fail();
  }
  const winTarget = desktopManifest.targets['win32-x64'];
  if (!winTarget) return fail();
  const helperComponent = winTarget.components['open-computer-use'];
  const workerComponent = winTarget.components['remote-desktop'];
  const nodeComponent = winTarget.components['imcodes-node'];
  if (
    !helperComponent
    || !isValidTransitionalReleaseVersion(helperComponent.version, targetVersion)
    || helperComponent.sha256 !== helperEntry.sha256
    || helperComponent.sizeBytes !== helperEntry.sizeBytes
  ) {
    return fail();
  }
  if (
    !workerComponent
    || !isValidTransitionalReleaseVersion(workerComponent.version, targetVersion)
    || workerComponent.sha256 !== workerEntry.sha256
    || workerComponent.sizeBytes !== workerEntry.sizeBytes
    || (workerEntry.authenticodeSignerSha256
      && workerComponent.compat.authenticodeSignerSha256
      && workerComponent.compat.authenticodeSignerSha256 !== workerEntry.authenticodeSignerSha256)
  ) {
    return fail();
  }
  if (nodeDescriptor.abiProfile !== 'edge') {
    if (
      !nodeComponent
      || !isValidTransitionalReleaseVersion(nodeComponent.version, targetVersion)
      || nodeComponent.sha256 !== nodeEntry.sha256
      || nodeComponent.sizeBytes !== nodeEntry.sizeBytes
      || (nodeComponent.compat.authenticodeSignerSha256
        && nodeComponent.compat.authenticodeSignerSha256 !== nodeSigner)
    ) {
      return fail();
    }
  }

  return {
    ok: true,
    bundle: {
      version: targetVersion,
      node: {
        sha256: nodeEntry.sha256,
        sizeBytes: nodeEntry.sizeBytes,
        version: targetVersion,
        authenticodeSignerSha256: nodeSigner,
      },
      helper: {
        sha256: helperEntry.sha256,
        sizeBytes: helperEntry.sizeBytes,
        version: targetVersion,
      },
      worker: {
        sha256: workerEntry.sha256,
        sizeBytes: workerEntry.sizeBytes,
        version: targetVersion,
        ...(workerManifest.authenticodeSignerSha256
          ? { authenticodeSignerSha256: workerManifest.authenticodeSignerSha256 }
          : {}),
      },
      workerManifest: {
        sha256: workerManifestEntry.sha256,
        sizeBytes: workerManifestEntry.sizeBytes,
        version: targetVersion,
      },
      virtualDisplay: {
        sha256: virtualDisplayEntry.sha256,
        sizeBytes: virtualDisplayEntry.sizeBytes,
        version: targetVersion,
      },
      desktopManifest: {
        sha256: desktopEntry.sha256,
        sizeBytes: desktopEntry.sizeBytes,
        version: targetVersion,
      },
    },
  };
}
