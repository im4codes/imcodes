import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONTROLLED_NODE_ABI_EDGE,
  CONTROLLED_NODE_ABI_MODERN,
} from '../../shared/controlled-node-abi.js';
import {
  CONTROLLED_NODE_ARTIFACT_ASSETS,
  CONTROLLED_NODE_ARTIFACT_HEADERS,
  CONTROLLED_NODE_EXTERNAL_REDIRECT_OPT_IN,
  CONTROLLED_NODE_OS_LINUX,
  CONTROLLED_NODE_OS_MAC,
  CONTROLLED_NODE_OS_WIN,
  CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_FILENAME,
  CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_SCHEMA_VERSION,
  controlledNodeComputerUseHelperFilename,
  controlledNodeReleaseArtifactEntryKey,
} from '../../shared/controlled-node-artifacts.js';
import {
  CONTROLLED_NODE_UPGRADE_STATUS,
  DAEMON_UPGRADE_DELIVERY_STATUS,
  DAEMON_UPGRADE_SOURCE,
  controlledNodeUpgradeStaggerMs,
} from '../../shared/daemon-upgrade.js';
import { REMOTE_DESKTOP_PROTOCOL_VERSION } from '../../shared/remote-desktop.js';
import { WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN } from '../../shared/remote-desktop-qualification.js';
import {
  REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME,
  REMOTE_DESKTOP_VIRTUAL_DISPLAY_MANIFEST_FILENAME,
  REMOTE_DESKTOP_WORKER_FILENAME,
  REMOTE_DESKTOP_WORKER_IPC_VERSION,
  REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX,
} from '../../shared/remote-desktop-worker.js';
import { generateControlledNodeReleaseManifest } from '../../scripts/generate-controlled-node-manifest.mjs';
import {
  CONTROLLED_NODE_SAFE_SELF_UPGRADE_CAPABILITY,
} from '../../shared/controlled-node-service.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { createEnrollRoutes } from '../src/routes/enroll.js';
import { machinesRoutes } from '../src/routes/machines.js';
import { serverRoutes } from '../src/routes/server.js';
import { sha256Hex, signJwt } from '../src/security/crypto.js';
import {
  ArtifactCatalog,
  resolveControlledNodeUpgradeArtifactAvailability,
} from '../src/services/controlled-node-artifact-catalog.js';
import {
  invalidateR2ReleaseManifestCache,
  invalidateReleaseArtifactsManifestCache,
  resolveControlledNodeExternalArtifactCandidates,
  setR2ManifestFetchForTests,
} from '../src/services/controlled-node-artifact-distribution.js';
import {
  DEFAULT_WINDOWS_TRANSITION_RELEASE,
  WINDOWS_TRANSITION_SUBDIR,
  WINDOWS_TRANSITION_UNAVAILABLE_ERROR,
  buildWindowsTransitionDistributionEnv,
  evaluateWindowsControlledNodeTransition,
  parseWindowsTransitionConfig,
} from '../src/services/windows-controlled-node-transition.js';
import { updateServerHeartbeat } from '../src/db/queries.js';
import {
  WsBridge,
  __setLegacyUpgradePublisherSignerResolverForTests,
} from '../src/ws/bridge.js';
import { resetDaemonUpgradePublicationGateForTest } from '../src/ws/daemon-upgrade-publication-gate.js';

class MockWs extends EventEmitter {
  readyState = 1;
  sentStrings: string[] = [];
  close = vi.fn(() => {
    this.readyState = 3;
  });

  send(data: string | Buffer): void {
    if (typeof data === 'string') {
      this.sentStrings.push(data);
    }
  }

  sentMessages(): Array<Record<string, unknown>> {
    return this.sentStrings.map((raw) => JSON.parse(raw) as Record<string, unknown>);
  }
}

const JWT_KEY = 'windows-transition-test-jwt-key!';
const TRANSITION_SIGNER = 'a'.repeat(64);
const LATEST_SIGNER = 'b'.repeat(64);
const tempDirs: string[] = [];

const ENV_KEYS = [
  'IMCODES_NODE_EXE_DIR',
  'APP_VERSION',
  'IMCODES_WINDOWS_TRANSITION_MIN_VERSION',
  'IMCODES_WINDOWS_TRANSITION_TARGET_VERSION',
  'IMCODES_WINDOWS_TRANSITION_ARTIFACT_DIR',
  'IMCODES_WINDOWS_TRANSITION_R2_PREFIX',
  'IMCODES_WINDOWS_TRANSITION_GITHUB_TAG',
  'USE_R2_ARTIFACT',
  'CONTROLLED_NODE_ARTIFACT_R2_BASE_URL',
  'CONTROLLED_NODE_ARTIFACT_R2_PREFIX',
  'CONTROLLED_NODE_ARTIFACT_GITHUB_REPO',
  'CONTROLLED_NODE_ARTIFACT_GITHUB_TAG',
  'CONTROLLED_NODE_ARTIFACT_GITHUB_BASE_URL',
] as const;

const savedEnv: Record<string, string | undefined> = {};

function sha256(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'imcodes-win-transition-'));
  tempDirs.push(dir);
  return dir;
}

function writeFullWindowsBundle(
  dir: string,
  version: string,
  options: {
    signer?: string;
    includeEdge?: boolean;
    includeHelper?: boolean;
    includeWorker?: boolean;
    includeDesktopManifest?: boolean;
    includeReleaseArtifactsManifest?: boolean;
  } = {},
): {
  nodeBytes: Buffer;
  helperBytes: Buffer;
  workerBytes: Buffer;
  workerManifestBytes: Buffer;
  desktopManifestBytes: Buffer;
} {
  const signer = options.signer ?? LATEST_SIGNER;
  mkdirSync(dir, { recursive: true });

  const nodeBytes = Buffer.from(`win-node-binary-${version}-${signer.slice(0, 8)}`);
  writeFileSync(join(dir, 'imcodes-node.exe'), nodeBytes);
  writeFileSync(join(dir, 'imcodes-node.exe.manifest.json'), JSON.stringify({
    schemaVersion: 1,
    artifact: {
      os: 'win',
      arch: 'x64',
      fileName: 'imcodes-node.exe',
      size: nodeBytes.length,
      sha256: sha256(nodeBytes),
      authenticodeSignerSha256: signer,
    },
    build: { version },
  }));

  if (options.includeEdge) {
    const edgeBytes = Buffer.from(`win-edge-binary-${version}-${signer.slice(0, 8)}`);
    writeFileSync(join(dir, 'imcodes-edge.exe'), edgeBytes);
    writeFileSync(join(dir, 'imcodes-edge.exe.manifest.json'), JSON.stringify({
      schemaVersion: 1,
      artifact: {
        os: 'win',
        arch: 'x64',
        abiProfile: CONTROLLED_NODE_ABI_EDGE,
        fileName: 'imcodes-edge.exe',
        size: edgeBytes.length,
        sha256: sha256(edgeBytes),
        authenticodeSignerSha256: signer,
      },
      build: { version },
    }));
  }

  const helperFilename = controlledNodeComputerUseHelperFilename(CONTROLLED_NODE_OS_WIN);
  const helperBytes = Buffer.from(`win-helper-binary-${version}`);
  if (options.includeHelper !== false) {
    const helperDir = join(dir, 'computer-use-helper', 'win32-x64');
    mkdirSync(helperDir, { recursive: true });
    writeFileSync(join(helperDir, helperFilename), helperBytes);
  }

  const workerDir = join(dir, 'remote-desktop-worker', 'win32-x64');
  const workerBytes = Buffer.from(`win-rd-worker-${version}`);
  const vdBytes = Buffer.from(`win-rd-vd-${version}`);
  const workerManifestObj = {
    manifestVersion: 2,
    workerVersion: version,
    protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
    ipcVersion: REMOTE_DESKTOP_WORKER_IPC_VERSION,
    os: 'win32',
    arch: 'x64',
    fileName: REMOTE_DESKTOP_WORKER_FILENAME,
    size: workerBytes.length,
    sha256: sha256(workerBytes),
    authenticodeSignerSha256: signer,
    libwebrtcRevision: WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN.mediaStackDecision.libwebrtcRevision,
    virtualDisplay: {
      archiveFileName: REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME,
      packageManifestFileName: REMOTE_DESKTOP_VIRTUAL_DISPLAY_MANIFEST_FILENAME,
      size: vdBytes.length,
      sha256: sha256(vdBytes),
    },
    toolchain: {
      msvc: '14.40',
      windowsSdk: '10.0.22621',
      cmake: '3.30.0',
      ninja: '1.12.0',
      depotTools: WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN.mediaStackDecision.depotToolsRevision,
    },
  };
  const workerManifestFilename = `${REMOTE_DESKTOP_WORKER_FILENAME}${REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}`;
  const workerManifestBytes = Buffer.from(JSON.stringify(workerManifestObj));
  if (options.includeWorker !== false) {
    mkdirSync(workerDir, { recursive: true });
    writeFileSync(join(workerDir, REMOTE_DESKTOP_WORKER_FILENAME), workerBytes);
    writeFileSync(join(workerDir, REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME), vdBytes);
    writeFileSync(join(workerDir, workerManifestFilename), workerManifestBytes);
  }

  const desktopManifestObj = {
    schemaVersion: 1,
    releaseVersion: version,
    gitSha: 'deadbeef'.repeat(5),
    generatedAt: new Date().toISOString(),
    targets: {
      'win32-x64': {
        target: 'win32-x64',
        os: 'win32',
        arch: 'x64',
        components: {
          'imcodes-node': {
            component: 'imcodes-node',
            version,
            fileName: 'imcodes-node.exe',
            sha256: sha256(nodeBytes),
            sizeBytes: nodeBytes.length,
            compat: { os: 'win32', arch: 'x64', authenticodeSignerSha256: signer },
          },
          'remote-desktop': {
            component: 'remote-desktop',
            version,
            fileName: REMOTE_DESKTOP_WORKER_FILENAME,
            sha256: sha256(workerBytes),
            sizeBytes: workerBytes.length,
            compat: { os: 'win32', arch: 'x64', protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION, authenticodeSignerSha256: signer },
          },
          'open-computer-use': {
            component: 'open-computer-use',
            version,
            fileName: helperFilename,
            sha256: sha256(helperBytes),
            sizeBytes: helperBytes.length,
            compat: { os: 'win32', arch: 'x64' },
          },
          'daemon-runtime': {
            component: 'daemon-runtime',
            version,
            fileName: 'daemon-runtime-win32-x64.zip',
            sha256: 'd'.repeat(64),
            sizeBytes: 128,
            compat: { os: 'win32', arch: 'x64', nodeVersion: 'v24.16.0', authenticodeSignerSha256: signer },
          },
        },
      },
    },
  };
  const desktopManifestBytes = Buffer.from(JSON.stringify(desktopManifestObj));
  if (options.includeDesktopManifest !== false) {
    writeFileSync(join(dir, 'desktop-release-win32-x64.manifest.json'), desktopManifestBytes);
  }

  if (options.includeReleaseArtifactsManifest !== false) {
    const manifestJson = {
      schemaVersion: CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_SCHEMA_VERSION,
      version,
      generatedAt: new Date().toISOString(),
      artifacts: {
        [controlledNodeReleaseArtifactEntryKey({
          asset: CONTROLLED_NODE_ARTIFACT_ASSETS.NODE,
          os: CONTROLLED_NODE_OS_WIN,
          arch: 'x64',
          abiProfile: CONTROLLED_NODE_ABI_MODERN,
        })]: {
          asset: CONTROLLED_NODE_ARTIFACT_ASSETS.NODE,
          os: CONTROLLED_NODE_OS_WIN,
          arch: 'x64',
          abiProfile: CONTROLLED_NODE_ABI_MODERN,
          assetFilename: 'imcodes-node-win-x64.exe',
          relativePath: 'imcodes-node.exe',
          sha256: sha256(nodeBytes),
          sizeBytes: nodeBytes.length,
          version,
          authenticodeSignerSha256: signer,
        },
        [controlledNodeReleaseArtifactEntryKey({
          asset: CONTROLLED_NODE_ARTIFACT_ASSETS.COMPUTER_USE_HELPER,
          os: CONTROLLED_NODE_OS_WIN,
          arch: 'x64',
        })]: {
          asset: CONTROLLED_NODE_ARTIFACT_ASSETS.COMPUTER_USE_HELPER,
          os: CONTROLLED_NODE_OS_WIN,
          arch: 'x64',
          assetFilename: helperFilename,
          relativePath: `computer-use-helper/win32-x64/${helperFilename}`,
          sha256: sha256(helperBytes),
          sizeBytes: helperBytes.length,
          version,
        },
        [controlledNodeReleaseArtifactEntryKey({
          asset: CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER,
          os: CONTROLLED_NODE_OS_WIN,
          arch: 'x64',
        })]: {
          asset: CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER,
          os: CONTROLLED_NODE_OS_WIN,
          arch: 'x64',
          assetFilename: REMOTE_DESKTOP_WORKER_FILENAME,
          relativePath: `remote-desktop-worker/win32-x64/${REMOTE_DESKTOP_WORKER_FILENAME}`,
          sha256: sha256(workerBytes),
          sizeBytes: workerBytes.length,
          version,
          authenticodeSignerSha256: signer,
        },
        [controlledNodeReleaseArtifactEntryKey({
          asset: CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER_MANIFEST,
          os: CONTROLLED_NODE_OS_WIN,
          arch: 'x64',
        })]: {
          asset: CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER_MANIFEST,
          os: CONTROLLED_NODE_OS_WIN,
          arch: 'x64',
          assetFilename: workerManifestFilename,
          relativePath: `remote-desktop-worker/win32-x64/${workerManifestFilename}`,
          sha256: sha256(workerManifestBytes),
          sizeBytes: workerManifestBytes.length,
          version,
        },
        [controlledNodeReleaseArtifactEntryKey({
          asset: CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_VIRTUAL_DISPLAY,
          os: CONTROLLED_NODE_OS_WIN,
          arch: 'x64',
        })]: {
          asset: CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_VIRTUAL_DISPLAY,
          os: CONTROLLED_NODE_OS_WIN,
          arch: 'x64',
          assetFilename: REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME,
          relativePath: `remote-desktop-worker/win32-x64/${REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME}`,
          sha256: sha256(vdBytes),
          sizeBytes: vdBytes.length,
          version,
        },
        [controlledNodeReleaseArtifactEntryKey({
          asset: CONTROLLED_NODE_ARTIFACT_ASSETS.DESKTOP_RELEASE_MANIFEST,
          os: CONTROLLED_NODE_OS_WIN,
          arch: 'x64',
        })]: {
          asset: CONTROLLED_NODE_ARTIFACT_ASSETS.DESKTOP_RELEASE_MANIFEST,
          os: CONTROLLED_NODE_OS_WIN,
          arch: 'x64',
          assetFilename: 'desktop-release-win32-x64.manifest.json',
          relativePath: 'desktop-release-win32-x64.manifest.json',
          sha256: sha256(desktopManifestBytes),
          sizeBytes: desktopManifestBytes.length,
          version,
        },
      },
    };
    writeFileSync(join(dir, CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_FILENAME), JSON.stringify(manifestJson));
  }

  return {
    nodeBytes,
    helperBytes,
    workerBytes,
    workerManifestBytes,
    desktopManifestBytes,
  };
}

function writeNonWindowsArtifacts(dir: string, version: string): void {
  const linuxBytes = Buffer.from(`linux-${version}`);
  writeFileSync(join(dir, 'imcodes-node-linux'), linuxBytes);
  writeFileSync(join(dir, 'imcodes-node-linux.manifest.json'), JSON.stringify({
    schemaVersion: 1,
    artifact: {
      os: 'linux',
      arch: 'x64',
      fileName: 'imcodes-node-linux',
      size: linuxBytes.length,
      sha256: sha256(linuxBytes),
    },
    build: { version },
  }));

  const macBytes = Buffer.from(`mac-${version}`);
  writeFileSync(join(dir, 'imcodes-node-macos'), macBytes);
  writeFileSync(join(dir, 'imcodes-node-macos.manifest.json'), JSON.stringify({
    schemaVersion: 1,
    artifact: {
      os: 'mac',
      arch: 'universal',
      fileName: 'imcodes-node-macos',
      size: macBytes.length,
      sha256: sha256(macBytes),
    },
    build: { version },
  }));
}

async function waitForPostAuthUpgradeArmed(bridge: WsBridge): Promise<void> {
  const internal = bridge as unknown as { authPromise: Promise<void> | null };
  const authPromise = internal.authPromise;
  expect(authPromise).not.toBeNull();
  await authPromise;
  expect(internal.authPromise).toBeNull();
  expect(bridge.isDaemonConnected()).toBe(true);
}

describe('Windows controlled-node transitional version routing and fail-closed gates', () => {
  let restorePublisherSignerResolver: (() => void) | null = null;
  const bridgesToCleanup: WsBridge[] = [];

  beforeEach(() => {
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    invalidateReleaseArtifactsManifestCache();
    invalidateR2ReleaseManifestCache();
    setR2ManifestFetchForTests(null);
    restorePublisherSignerResolver = __setLegacyUpgradePublisherSignerResolverForTests(
      async () => TRANSITION_SIGNER,
    );
  });

  afterEach(() => {
    while (bridgesToCleanup.length > 0) {
      bridgesToCleanup.pop()!.dispose();
    }
    restorePublisherSignerResolver?.();
    restorePublisherSignerResolver = null;
    vi.restoreAllMocks();
    vi.useRealTimers();
    resetDaemonUpgradePublicationGateForTest();
    setR2ManifestFetchForTests(null);
    invalidateReleaseArtifactsManifestCache();
    invalidateR2ReleaseManifestCache();
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('preserves existing single-track latest resolution when transition is explicitly disabled with off/false/disabled/none', async () => {
    const mainDir = makeTempDir();
    writeFullWindowsBundle(mainDir, '0.3.0');
    writeFullWindowsBundle(join(mainDir, WINDOWS_TRANSITION_SUBDIR), '0.2.0', { signer: TRANSITION_SIGNER });
    const catalog = new ArtifactCatalog();

    for (const offValue of ['off', 'OFF', 'false', 'disabled', 'none']) {
      process.env.IMCODES_WINDOWS_TRANSITION_MIN_VERSION = offValue;
      const avail = await resolveControlledNodeUpgradeArtifactAvailability({
        os: CONTROLLED_NODE_OS_WIN,
        arch: 'x64',
        abiProfile: CONTROLLED_NODE_ABI_MODERN,
        nodeRole: NODE_ROLE.CONTROLLED,
        daemonVersion: '0.1.0',
        artifactDir: mainDir,
        artifactCatalog: catalog,
      });
      expect(avail).toEqual({
        configured: true,
        available: true,
        targetVersion: '0.3.0',
        bridgedToEdge: false,
      });
    }
  });

  it('defaults to pinned 2026.12.9584-dev.8136 transition constants when unset and isolates overridden versions from built-in R2/GitHub defaults', async () => {
    const defaultCfg = parseWindowsTransitionConfig({});
    expect(defaultCfg).toEqual({
      enabled: true,
      configInvalid: false,
      minVersion: DEFAULT_WINDOWS_TRANSITION_RELEASE.minVersion,
      targetVersion: DEFAULT_WINDOWS_TRANSITION_RELEASE.targetVersion,
      artifactDirOverride: null,
      r2Prefix: DEFAULT_WINDOWS_TRANSITION_RELEASE.r2Prefix,
      githubTag: DEFAULT_WINDOWS_TRANSITION_RELEASE.githubTag,
    });
    expect(defaultCfg.minVersion).toBe('2026.12.9584-dev.8136');
    expect(defaultCfg.targetVersion).toBe('2026.12.9584-dev.8136');
    expect(defaultCfg.r2Prefix).toBe('windows-transition/controlled-node-v2026.12.9584-dev.8136');
    expect(defaultCfg.githubTag).toBe('controlled-node-v2026.12.9584-dev.8136');

    const rootPrefixedEnv = buildWindowsTransitionDistributionEnv(
      { CONTROLLED_NODE_ARTIFACT_R2_PREFIX: 'tenant-a', USE_R2_ARTIFACT: 'true' },
      '2026.12.9584-dev.8136',
      {},
    );
    expect(rootPrefixedEnv.CONTROLLED_NODE_ARTIFACT_R2_PREFIX).toBe(
      'tenant-a/windows-transition/controlled-node-v2026.12.9584-dev.8136',
    );
    expect(rootPrefixedEnv.USE_R2_ARTIFACT).toBe('true');

    const explicitOverrideWithRootEnv = buildWindowsTransitionDistributionEnv(
      { CONTROLLED_NODE_ARTIFACT_R2_PREFIX: 'tenant-a', USE_R2_ARTIFACT: 'true' },
      '2026.12.9584-dev.8136',
      { IMCODES_WINDOWS_TRANSITION_R2_PREFIX: 'custom/controlled-node-v2026.12.9584-dev.8136' },
    );
    expect(explicitOverrideWithRootEnv.CONTROLLED_NODE_ARTIFACT_R2_PREFIX).toBe(
      'custom/controlled-node-v2026.12.9584-dev.8136',
    );

    for (const optOut of ['off', 'false', 'disabled', 'none', ' OFF ']) {
      expect(parseWindowsTransitionConfig({ IMCODES_WINDOWS_TRANSITION_MIN_VERSION: optOut })).toEqual({
        enabled: false,
        configInvalid: false,
        minVersion: null,
        targetVersion: null,
        artifactDirOverride: null,
        r2Prefix: null,
        githubTag: null,
      });
    }

    // Overriding minVersion or targetVersion must NEVER mix built-in 2026.12.9584-dev.8136 R2/GitHub metadata.
    const minOverrideCfg = parseWindowsTransitionConfig({
      IMCODES_WINDOWS_TRANSITION_MIN_VERSION: '0.2.0',
    });
    expect(minOverrideCfg).toMatchObject({
      enabled: true,
      configInvalid: false,
      minVersion: '0.2.0',
      targetVersion: '0.2.0',
      r2Prefix: null,
      githubTag: null,
    });
    const targetOverrideCfg = parseWindowsTransitionConfig({
      IMCODES_WINDOWS_TRANSITION_TARGET_VERSION: '2026.12.9600-dev.9000',
    });
    expect(targetOverrideCfg).toMatchObject({
      enabled: true,
      configInvalid: false,
      minVersion: '2026.12.9584-dev.8136',
      targetVersion: '2026.12.9600-dev.9000',
      r2Prefix: null,
      githubTag: null,
    });
    const distOverrideEnv = buildWindowsTransitionDistributionEnv(
      { CONTROLLED_NODE_ARTIFACT_R2_PREFIX: 'dev', USE_R2_ARTIFACT: 'true' },
      '2026.12.9600-dev.9000',
      { IMCODES_WINDOWS_TRANSITION_TARGET_VERSION: '2026.12.9600-dev.9000' },
    );
    expect(distOverrideEnv.CONTROLLED_NODE_ARTIFACT_R2_PREFIX).toBeUndefined();
    expect(distOverrideEnv.USE_R2_ARTIFACT).toBe('false');
    expect(distOverrideEnv.CONTROLLED_NODE_ARTIFACT_GITHUB_TAG).toBe('controlled-node-v2026.12.9600-dev.9000');
    expect(distOverrideEnv.CONTROLLED_NODE_ARTIFACT_GITHUB_REPO).toBeUndefined();

    // R2 404 candidate resolution tests: zero-config fallback to built-in GitHub Release, custom version, explicit repo override, and explicit tag disable/invalid.
    const candidateManifestDir = makeTempDir();
    const realNodeSpec = DEFAULT_WINDOWS_TRANSITION_RELEASE.files['imcodes-node.exe'];
    writeFileSync(
      join(candidateManifestDir, CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_FILENAME),
      JSON.stringify({
        schemaVersion: CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_SCHEMA_VERSION,
        version: DEFAULT_WINDOWS_TRANSITION_RELEASE.version,
        artifacts: {
          [controlledNodeReleaseArtifactEntryKey({
            asset: CONTROLLED_NODE_ARTIFACT_ASSETS.NODE,
            os: CONTROLLED_NODE_OS_WIN,
            arch: 'x64',
          })]: {
            asset: CONTROLLED_NODE_ARTIFACT_ASSETS.NODE,
            assetFilename: 'imcodes-node.exe',
            relativePath: 'imcodes-node.exe',
            sha256: realNodeSpec.sha256,
            sizeBytes: realNodeSpec.sizeBytes,
            version: DEFAULT_WINDOWS_TRANSITION_RELEASE.version,
            os: CONTROLLED_NODE_OS_WIN,
            arch: 'x64',
            authenticodeSignerSha256: DEFAULT_WINDOWS_TRANSITION_RELEASE.authenticodeSignerSha256,
          },
        },
      }),
    );
    const nodeIdentity = {
      asset: CONTROLLED_NODE_ARTIFACT_ASSETS.NODE,
      os: CONTROLLED_NODE_OS_WIN,
      arch: 'x64',
      sha256: realNodeSpec.sha256,
      sizeBytes: realNodeSpec.sizeBytes,
      version: DEFAULT_WINDOWS_TRANSITION_RELEASE.version,
      authenticodeSignerSha256: DEFAULT_WINDOWS_TRANSITION_RELEASE.authenticodeSignerSha256,
    };
    setR2ManifestFetchForTests(async () => new Response('not found', { status: 404 }));

    // (1) Zero-config empty env falls back to pinned im4codes/imcodes + controlled-node-v2026.12.9584-dev.8136 GitHub Release URL.
    const defaultCandidates = await resolveControlledNodeExternalArtifactCandidates(
      candidateManifestDir,
      buildWindowsTransitionDistributionEnv({}, DEFAULT_WINDOWS_TRANSITION_RELEASE.version, {}),
      nodeIdentity,
    );
    expect(defaultCandidates.map((c) => ({ tier: c.tier, url: c.url }))).toEqual([
      {
        tier: 'github',
        url: 'https://github.com/im4codes/imcodes/releases/download/controlled-node-v2026.12.9584-dev.8136/imcodes-node.exe',
      },
    ]);

    // (2) Explicit CONTROLLED_NODE_ARTIFACT_GITHUB_REPO override is preserved instead of being overwritten by im4codes/imcodes.
    const customRepoCandidates = await resolveControlledNodeExternalArtifactCandidates(
      candidateManifestDir,
      buildWindowsTransitionDistributionEnv(
        { CONTROLLED_NODE_ARTIFACT_GITHUB_REPO: 'fork-org/imcodes-fork' },
        DEFAULT_WINDOWS_TRANSITION_RELEASE.version,
        {},
      ),
      nodeIdentity,
    );
    expect(customRepoCandidates.map((c) => ({ tier: c.tier, url: c.url }))).toEqual([
      {
        tier: 'github',
        url: 'https://github.com/fork-org/imcodes-fork/releases/download/controlled-node-v2026.12.9584-dev.8136/imcodes-node.exe',
      },
    ]);

    // (3) Explicit disabled or invalid IMCODES_WINDOWS_TRANSITION_GITHUB_TAG clears BOTH tag and repo (even if repo was set) -> [].
    for (const disabledOrInvalidTag of ['off', 'OFF', 'false', 'disabled', 'none', 'latest', 'controlled-node-v0.3.0']) {
      const disabledEnv = buildWindowsTransitionDistributionEnv(
        { CONTROLLED_NODE_ARTIFACT_GITHUB_REPO: 'im4codes/imcodes' },
        DEFAULT_WINDOWS_TRANSITION_RELEASE.version,
        { IMCODES_WINDOWS_TRANSITION_GITHUB_TAG: disabledOrInvalidTag },
      );
      expect(disabledEnv.CONTROLLED_NODE_ARTIFACT_GITHUB_TAG).toBeUndefined();
      expect(disabledEnv.CONTROLLED_NODE_ARTIFACT_GITHUB_REPO).toBeUndefined();
      const disabledCandidates = await resolveControlledNodeExternalArtifactCandidates(
        candidateManifestDir,
        disabledEnv,
        nodeIdentity,
      );
      expect(disabledCandidates).toEqual([]);
    }

    // (4) Custom minVersion without explicit CONTROLLED_NODE_ARTIFACT_GITHUB_REPO does not inherit im4codes/imcodes.
    const customVersionManifestDir = makeTempDir();
    writeFullWindowsBundle(customVersionManifestDir, '0.2.0', { signer: TRANSITION_SIGNER });
    const customVerDistEnv = buildWindowsTransitionDistributionEnv(
      {},
      '0.2.0',
      { IMCODES_WINDOWS_TRANSITION_MIN_VERSION: '0.2.0' },
    );
    expect(customVerDistEnv.CONTROLLED_NODE_ARTIFACT_GITHUB_REPO).toBeUndefined();
    expect(customVerDistEnv.CONTROLLED_NODE_ARTIFACT_GITHUB_TAG).toBe('controlled-node-v0.2.0');
    const customVerCandidates = await resolveControlledNodeExternalArtifactCandidates(
      customVersionManifestDir,
      customVerDistEnv,
      {
        asset: CONTROLLED_NODE_ARTIFACT_ASSETS.NODE,
        os: CONTROLLED_NODE_OS_WIN,
        arch: 'x64',
        sha256: sha256(Buffer.from(`win-node-binary-0.2.0-${TRANSITION_SIGNER.slice(0, 8)}`)),
        sizeBytes: Buffer.from(`win-node-binary-0.2.0-${TRANSITION_SIGNER.slice(0, 8)}`).length,
        version: '0.2.0',
        authenticodeSignerSha256: TRANSITION_SIGNER,
      },
    );
    expect(customVerCandidates).toEqual([]);
    setR2ManifestFetchForTests(null);

    // End-to-end default routing with env completely unset: < V_transition -> 2026.12.9584-dev.8136, >= V_transition -> latest.
    const mainDir = makeTempDir();
    writeFullWindowsBundle(mainDir, '2026.12.9600-dev.9000');
    writeFullWindowsBundle(join(mainDir, WINDOWS_TRANSITION_SUBDIR), DEFAULT_WINDOWS_TRANSITION_RELEASE.targetVersion, {
      signer: DEFAULT_WINDOWS_TRANSITION_RELEASE.authenticodeSignerSha256,
    });
    const catalog = new ArtifactCatalog();

    expect(evaluateWindowsControlledNodeTransition({
      nodeRole: NODE_ROLE.CONTROLLED,
      os: CONTROLLED_NODE_OS_WIN,
      daemonVersion: '2026.12.9580-dev.8100',
    }, {})).toEqual({
      required: true,
      configInvalid: false,
      minVersion: '2026.12.9584-dev.8136',
      targetVersion: '2026.12.9584-dev.8136',
    });

    expect(await resolveControlledNodeUpgradeArtifactAvailability({
      os: CONTROLLED_NODE_OS_WIN,
      arch: 'x64',
      abiProfile: CONTROLLED_NODE_ABI_MODERN,
      nodeRole: NODE_ROLE.CONTROLLED,
      daemonVersion: '2026.12.9580-dev.8100',
      artifactDir: mainDir,
      artifactCatalog: catalog,
    })).toEqual({
      configured: true,
      available: true,
      targetVersion: '2026.12.9584-dev.8136',
      bridgedToEdge: false,
    });

    for (const currentOrNewer of ['2026.12.9584-dev.8136', '2026.12.9584', '2026.12.9600-dev.9000']) {
      expect(await resolveControlledNodeUpgradeArtifactAvailability({
        os: CONTROLLED_NODE_OS_WIN,
        arch: 'x64',
        abiProfile: CONTROLLED_NODE_ABI_MODERN,
        nodeRole: NODE_ROLE.CONTROLLED,
        daemonVersion: currentOrNewer,
        artifactDir: mainDir,
        artifactCatalog: catalog,
      })).toEqual({
        configured: true,
        available: true,
        targetVersion: '2026.12.9600-dev.9000',
        bridgedToEdge: false,
      });
    }
  });

  it('routes legacy Windows controlled nodes to transitional release and keeps >= minVersion + non-Windows/full on latest', async () => {
    const mainDir = makeTempDir();
    writeFullWindowsBundle(mainDir, '0.3.0');
    writeNonWindowsArtifacts(mainDir, '0.3.0');
    writeFullWindowsBundle(join(mainDir, WINDOWS_TRANSITION_SUBDIR), '0.2.0', { signer: TRANSITION_SIGNER });
    process.env.IMCODES_WINDOWS_TRANSITION_MIN_VERSION = '0.2.0';
    const catalog = new ArtifactCatalog();

    for (const legacyVer of [null, undefined, '', 'not-a-semver', '0.1.9', '0.2.0-dev.1']) {
      const avail = await resolveControlledNodeUpgradeArtifactAvailability({
        os: CONTROLLED_NODE_OS_WIN,
        arch: 'x64',
        abiProfile: CONTROLLED_NODE_ABI_MODERN,
        nodeRole: NODE_ROLE.CONTROLLED,
        daemonVersion: legacyVer,
        artifactDir: mainDir,
        artifactCatalog: catalog,
      });
      expect(avail).toEqual({
        configured: true,
        available: true,
        targetVersion: '0.2.0',
        bridgedToEdge: false,
      });
    }

    for (const currentOrNewer of ['0.2.0', '0.2.1', '0.3.0-dev.1']) {
      const avail = await resolveControlledNodeUpgradeArtifactAvailability({
        os: CONTROLLED_NODE_OS_WIN,
        arch: 'x64',
        abiProfile: CONTROLLED_NODE_ABI_MODERN,
        nodeRole: NODE_ROLE.CONTROLLED,
        daemonVersion: currentOrNewer,
        artifactDir: mainDir,
        artifactCatalog: catalog,
      });
      expect(avail).toEqual({
        configured: true,
        available: true,
        targetVersion: '0.3.0',
        bridgedToEdge: false,
      });
    }

    for (const nonWinOs of [CONTROLLED_NODE_OS_LINUX, CONTROLLED_NODE_OS_MAC]) {
      const avail = await resolveControlledNodeUpgradeArtifactAvailability({
        os: nonWinOs,
        arch: nonWinOs === CONTROLLED_NODE_OS_MAC ? 'universal' : 'x64',
        abiProfile: CONTROLLED_NODE_ABI_MODERN,
        nodeRole: NODE_ROLE.CONTROLLED,
        daemonVersion: '0.1.0',
        artifactDir: mainDir,
        artifactCatalog: catalog,
      });
      expect(avail).toEqual({
        configured: true,
        available: true,
        targetVersion: '0.3.0',
        bridgedToEdge: false,
      });
    }

    const fullDaemonAvail = await resolveControlledNodeUpgradeArtifactAvailability({
      os: CONTROLLED_NODE_OS_WIN,
      arch: 'x64',
      abiProfile: CONTROLLED_NODE_ABI_MODERN,
      nodeRole: NODE_ROLE.FULL,
      daemonVersion: '0.1.0',
      artifactDir: mainDir,
      artifactCatalog: catalog,
    });
    expect(fullDaemonAvail.targetVersion).toBe('0.3.0');
  });

  it('fails closed (never falling back to latest) when transitional archive or threshold config is invalid/missing', async () => {
    const mainDir = makeTempDir();
    writeFullWindowsBundle(mainDir, '0.3.0');
    const catalog = new ArtifactCatalog();

    // Missing windows-transition dir (and no IMCODES_WINDOWS_TRANSITION_ARTIFACT_DIR)
    process.env.IMCODES_WINDOWS_TRANSITION_MIN_VERSION = '0.2.0';
    expect(await resolveControlledNodeUpgradeArtifactAvailability({
      os: CONTROLLED_NODE_OS_WIN,
      arch: 'x64',
      abiProfile: CONTROLLED_NODE_ABI_MODERN,
      nodeRole: NODE_ROLE.CONTROLLED,
      daemonVersion: '0.1.0',
      artifactDir: mainDir,
      artifactCatalog: catalog,
    })).toEqual({
      configured: true,
      available: false,
      reason: WINDOWS_TRANSITION_UNAVAILABLE_ERROR,
    });

    // Even when IMCODES_NODE_EXE_DIR is unset completely, must NOT claim available!
    expect(await resolveControlledNodeUpgradeArtifactAvailability({
      os: CONTROLLED_NODE_OS_WIN,
      arch: 'x64',
      abiProfile: CONTROLLED_NODE_ABI_MODERN,
      nodeRole: NODE_ROLE.CONTROLLED,
      daemonVersion: '0.1.0',
    })).toEqual({
      configured: true,
      available: false,
      reason: WINDOWS_TRANSITION_UNAVAILABLE_ERROR,
    });

    // Pointing transition dir back at mainDir fails closed.
    process.env.IMCODES_WINDOWS_TRANSITION_ARTIFACT_DIR = mainDir;
    expect(await resolveControlledNodeUpgradeArtifactAvailability({
      os: CONTROLLED_NODE_OS_WIN,
      arch: 'x64',
      abiProfile: CONTROLLED_NODE_ABI_MODERN,
      nodeRole: NODE_ROLE.CONTROLLED,
      daemonVersion: '0.1.0',
      artifactDir: mainDir,
      artifactCatalog: catalog,
    })).toEqual({
      configured: true,
      available: false,
      reason: WINDOWS_TRANSITION_UNAVAILABLE_ERROR,
    });

    // Transitional dir whose bundled version is < minVersion fails closed (prevents infinite Step 1 loop).
    const olderTransitionDir = makeTempDir();
    writeFullWindowsBundle(olderTransitionDir, '0.1.5', { signer: TRANSITION_SIGNER });
    process.env.IMCODES_WINDOWS_TRANSITION_ARTIFACT_DIR = olderTransitionDir;
    expect(await resolveControlledNodeUpgradeArtifactAvailability({
      os: CONTROLLED_NODE_OS_WIN,
      arch: 'x64',
      abiProfile: CONTROLLED_NODE_ABI_MODERN,
      nodeRole: NODE_ROLE.CONTROLLED,
      daemonVersion: '0.1.0',
      artifactDir: mainDir,
      artifactCatalog: catalog,
    })).toEqual({
      configured: true,
      available: false,
      reason: WINDOWS_TRANSITION_UNAVAILABLE_ERROR,
    });

    // Wait: a complete 0.3.0 bundle placed into the transitional dir must fail closed when pinned to 0.2.0.
    const newerInTransitionDir = makeTempDir();
    writeFullWindowsBundle(newerInTransitionDir, '0.3.0', { signer: TRANSITION_SIGNER });
    process.env.IMCODES_WINDOWS_TRANSITION_ARTIFACT_DIR = newerInTransitionDir;
    expect(await resolveControlledNodeUpgradeArtifactAvailability({
      os: CONTROLLED_NODE_OS_WIN,
      arch: 'x64',
      abiProfile: CONTROLLED_NODE_ABI_MODERN,
      nodeRole: NODE_ROLE.CONTROLLED,
      daemonVersion: '0.1.0',
      artifactDir: mainDir,
      artifactCatalog: catalog,
    })).toEqual({
      configured: true,
      available: false,
      reason: WINDOWS_TRANSITION_UNAVAILABLE_ERROR,
    });

    // Separate threshold (< 0.2.0) and pinned transitional target (0.2.1): accepts 0.2.1, rejects 0.3.0.
    const patchTransitionDir = makeTempDir();
    writeFullWindowsBundle(patchTransitionDir, '0.2.1', { signer: TRANSITION_SIGNER });
    process.env.IMCODES_WINDOWS_TRANSITION_MIN_VERSION = '0.2.0';
    process.env.IMCODES_WINDOWS_TRANSITION_TARGET_VERSION = '0.2.1';
    process.env.IMCODES_WINDOWS_TRANSITION_ARTIFACT_DIR = patchTransitionDir;
    expect(await resolveControlledNodeUpgradeArtifactAvailability({
      os: CONTROLLED_NODE_OS_WIN,
      arch: 'x64',
      abiProfile: CONTROLLED_NODE_ABI_MODERN,
      nodeRole: NODE_ROLE.CONTROLLED,
      daemonVersion: '0.1.9',
      artifactDir: mainDir,
      artifactCatalog: catalog,
    })).toEqual({
      configured: true,
      available: true,
      targetVersion: '0.2.1',
      bridgedToEdge: false,
    });
    expect(await resolveControlledNodeUpgradeArtifactAvailability({
      os: CONTROLLED_NODE_OS_WIN,
      arch: 'x64',
      abiProfile: CONTROLLED_NODE_ABI_MODERN,
      nodeRole: NODE_ROLE.CONTROLLED,
      daemonVersion: '0.2.0',
      artifactDir: mainDir,
      artifactCatalog: catalog,
    })).toEqual({
      configured: true,
      available: true,
      targetVersion: '0.3.0',
      bridgedToEdge: false,
    });
    delete process.env.IMCODES_WINDOWS_TRANSITION_TARGET_VERSION;

    // Missing helper or release-artifacts-manifest in transitional bundle fails closed.
    const missingHelperDir = makeTempDir();
    writeFullWindowsBundle(missingHelperDir, '0.2.0', { signer: TRANSITION_SIGNER, includeHelper: false });
    process.env.IMCODES_WINDOWS_TRANSITION_ARTIFACT_DIR = missingHelperDir;
    expect(await resolveControlledNodeUpgradeArtifactAvailability({
      os: CONTROLLED_NODE_OS_WIN,
      arch: 'x64',
      abiProfile: CONTROLLED_NODE_ABI_MODERN,
      nodeRole: NODE_ROLE.CONTROLLED,
      daemonVersion: '0.1.0',
      artifactDir: mainDir,
      artifactCatalog: catalog,
    })).toEqual({
      configured: true,
      available: false,
      reason: WINDOWS_TRANSITION_UNAVAILABLE_ERROR,
    });

    const missingReleaseArtifactsDir = makeTempDir();
    writeFullWindowsBundle(missingReleaseArtifactsDir, '0.2.0', {
      signer: TRANSITION_SIGNER,
      includeReleaseArtifactsManifest: false,
    });
    process.env.IMCODES_WINDOWS_TRANSITION_ARTIFACT_DIR = missingReleaseArtifactsDir;
    expect(await resolveControlledNodeUpgradeArtifactAvailability({
      os: CONTROLLED_NODE_OS_WIN,
      arch: 'x64',
      abiProfile: CONTROLLED_NODE_ABI_MODERN,
      nodeRole: NODE_ROLE.CONTROLLED,
      daemonVersion: '0.1.0',
      artifactDir: mainDir,
      artifactCatalog: catalog,
    })).toEqual({
      configured: true,
      available: false,
      reason: WINDOWS_TRANSITION_UNAVAILABLE_ERROR,
    });

    // Malformed minVersion fails closed for Windows controlled nodes.
    process.env.IMCODES_WINDOWS_TRANSITION_MIN_VERSION = 'latest';
    const validTransitionDir = makeTempDir();
    writeFullWindowsBundle(validTransitionDir, '0.2.0', { signer: TRANSITION_SIGNER });
    process.env.IMCODES_WINDOWS_TRANSITION_ARTIFACT_DIR = validTransitionDir;
    expect(await resolveControlledNodeUpgradeArtifactAvailability({
      os: CONTROLLED_NODE_OS_WIN,
      arch: 'x64',
      abiProfile: CONTROLLED_NODE_ABI_MODERN,
      nodeRole: NODE_ROLE.CONTROLLED,
      daemonVersion: '0.1.0',
      artifactDir: mainDir,
      artifactCatalog: catalog,
    })).toEqual({
      configured: true,
      available: false,
      reason: WINDOWS_TRANSITION_UNAVAILABLE_ERROR,
    });
  });

  it('serves transitional assets on /api/enroll/v2/node-artifact, pins external redirects away from latest R2/GitHub, and returns 503 when unavailable', async () => {
    const mainDir = makeTempDir();
    const latestBundle = writeFullWindowsBundle(mainDir, '0.3.0', { signer: LATEST_SIGNER });
    const transitionDir = join(mainDir, WINDOWS_TRANSITION_SUBDIR);
    const transBundle = writeFullWindowsBundle(transitionDir, '0.2.0', { signer: TRANSITION_SIGNER });

    process.env.IMCODES_NODE_EXE_DIR = mainDir;
    process.env.IMCODES_WINDOWS_TRANSITION_MIN_VERSION = '0.2.0';
    process.env.CONTROLLED_NODE_ARTIFACT_GITHUB_REPO = 'im4codes/imcodes';
    process.env.CONTROLLED_NODE_ARTIFACT_GITHUB_TAG = 'controlled-node-v0.3.0';
    process.env.CONTROLLED_NODE_ARTIFACT_R2_BASE_URL = 'https://dl.example.test';

    // Simulate R2 live manifest reporting 0.3.0 (latest) on default master channel,
    // plus an optional isolated transition prefix reporting 0.2.0.
    setR2ManifestFetchForTests(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith(`https://dl.example.test/win-transition/v0.2.0/master/${CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_FILENAME}`)) {
        return new Response(JSON.stringify({ version: '0.2.0' }), { status: 200 });
      }
      if (url.startsWith(`https://dl.example.test/master/${CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_FILENAME}`)) {
        return new Response(JSON.stringify({ version: '0.3.0' }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });

    const tokenLegacy = 'tok-legacy-win';
    const tokenHop2 = 'tok-hop2-win';
    const tokenMissingVer = 'tok-missing-ver-win';
    const tokenFullWin = 'tok-full-win';
    const tokenUnprovenHop2 = 'tok-unproven-hop2-win';
    const tokenOfflineHop2 = 'tok-offline-hop2-win';
    const tokenOfflineStaleGenHop2 = 'tok-offline-stale-gen-hop2-win';
    const servers = [
      {
        id: 'srv-win-legacy',
        user_id: 'owner-1',
        token_hash: sha256Hex(tokenLegacy),
        node_role: NODE_ROLE.CONTROLLED,
        revoked_at: null,
        os: CONTROLLED_NODE_OS_WIN,
        arch: 'x64',
        abi_profile: CONTROLLED_NODE_ABI_MODERN,
        status: 'online',
        last_heartbeat_at: Date.now(),
        controlled_transition_auth_generation: null,
        daemon_version: '0.1.9',
        owner_status: 'active',
      },
      {
        id: 'srv-win-hop2',
        user_id: 'owner-1',
        token_hash: sha256Hex(tokenHop2),
        node_role: NODE_ROLE.CONTROLLED,
        revoked_at: null,
        os: CONTROLLED_NODE_OS_WIN,
        arch: 'x64',
        abi_profile: CONTROLLED_NODE_ABI_MODERN,
        status: 'online',
        last_heartbeat_at: Date.now(),
        controlled_transition_auth_generation: 'verified-hop2-gen',
        daemon_version: '0.2.0',
        owner_status: 'active',
      },
      {
        id: 'srv-win-unproven-hop2',
        user_id: 'owner-1',
        token_hash: sha256Hex(tokenUnprovenHop2),
        node_role: NODE_ROLE.CONTROLLED,
        revoked_at: null,
        os: CONTROLLED_NODE_OS_WIN,
        arch: 'x64',
        abi_profile: CONTROLLED_NODE_ABI_MODERN,
        status: 'online',
        last_heartbeat_at: Date.now(),
        controlled_transition_auth_generation: null,
        daemon_version: '0.2.0',
        owner_status: 'active',
      },
      {
        id: 'srv-win-offline-stale-gen',
        user_id: 'owner-1',
        token_hash: sha256Hex(tokenOfflineStaleGenHop2),
        node_role: NODE_ROLE.CONTROLLED,
        revoked_at: null,
        os: CONTROLLED_NODE_OS_WIN,
        arch: 'x64',
        abi_profile: CONTROLLED_NODE_ABI_MODERN,
        status: 'offline',
        last_heartbeat_at: Date.now(),
        controlled_transition_auth_generation: 'verified-hop2-gen',
        daemon_version: '0.2.0',
        owner_status: 'active',
      },
      {
        id: 'srv-win-offline-hop2',
        user_id: 'owner-1',
        token_hash: sha256Hex(tokenOfflineHop2),
        node_role: NODE_ROLE.CONTROLLED,
        revoked_at: null,
        os: CONTROLLED_NODE_OS_WIN,
        arch: 'x64',
        abi_profile: CONTROLLED_NODE_ABI_MODERN,
        status: 'offline',
        last_heartbeat_at: Date.now(),
        controlled_transition_auth_generation: null,
        daemon_version: '0.2.0',
        owner_status: 'active',
      },
      {
        id: 'srv-win-missing',
        token_hash: sha256Hex(tokenMissingVer),
        node_role: NODE_ROLE.CONTROLLED,
        revoked_at: null,
        os: null,
        arch: null,
        abi_profile: CONTROLLED_NODE_ABI_MODERN,
        daemon_version: null,
        owner_status: 'active',
      },
      {
        id: 'srv-win-full',
        token_hash: sha256Hex(tokenFullWin),
        node_role: NODE_ROLE.FULL,
        revoked_at: null,
        os: CONTROLLED_NODE_OS_WIN,
        arch: 'x64',
        abi_profile: CONTROLLED_NODE_ABI_MODERN,
        daemon_version: '0.1.0',
        owner_status: 'active',
      },
    ];

    const mockDb = {
      query: async () => [],
      queryOne: async (_sql: string, params: unknown[] = []) => (
        servers.find((s) => params.includes(s.id)) ?? null
      ),
      execute: async () => ({ changes: 1 }),
    } as unknown as Database;

    const app = new Hono<{ Bindings: Env }>();
    app.onError((err, c) => {
      throw err;
    });
    app.use('*', async (c, next) => {
      c.env = { DB: mockDb } as unknown as Env;
      await next();
    });
    app.route('/api/enroll', createEnrollRoutes(new ArtifactCatalog()));

    // 1. Legacy Windows controlled node receives 0.2.0 for NODE, worker, worker manifest, helper, and desktop release manifest
    const nodeRes = await app.request(
      '/api/enroll/v2/node-artifact?serverId=srv-win-legacy&os=win&arch=x64&asset=node',
      { headers: { authorization: `Bearer ${tokenLegacy}` } },
    );
    expect(nodeRes.status).toBe(200);
    expect(nodeRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION)).toBe('0.2.0');
    expect(nodeRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.SHA256)).toBe(sha256(transBundle.nodeBytes));
    expect(Buffer.from(await nodeRes.arrayBuffer())).toEqual(transBundle.nodeBytes);

    const helperRes = await app.request(
      `/api/enroll/v2/node-artifact?serverId=srv-win-legacy&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.COMPUTER_USE_HELPER}`,
      { headers: { authorization: `Bearer ${tokenLegacy}` } },
    );
    expect(helperRes.status).toBe(200);
    expect(helperRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.SHA256)).toBe(sha256(transBundle.helperBytes));
    expect(Buffer.from(await helperRes.arrayBuffer())).toEqual(transBundle.helperBytes);

    const workerRes = await app.request(
      `/api/enroll/v2/node-artifact?serverId=srv-win-legacy&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER}`,
      { headers: { authorization: `Bearer ${tokenLegacy}` } },
    );
    expect(workerRes.status).toBe(200);
    expect(workerRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION)).toBe('0.2.0');
    expect(Buffer.from(await workerRes.arrayBuffer())).toEqual(transBundle.workerBytes);

    const workerManifestRes = await app.request(
      `/api/enroll/v2/node-artifact?serverId=srv-win-legacy&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER_MANIFEST}`,
      { headers: { authorization: `Bearer ${tokenLegacy}` } },
    );
    expect(workerManifestRes.status).toBe(200);
    expect(workerManifestRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION)).toBe('0.2.0');
    await workerManifestRes.arrayBuffer();

    const desktopManifestRes = await app.request(
      `/api/enroll/v2/node-artifact?serverId=srv-win-legacy&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.DESKTOP_RELEASE_MANIFEST}`,
      { headers: { authorization: `Bearer ${tokenLegacy}` } },
    );
    expect(desktopManifestRes.status).toBe(200);
    expect(desktopManifestRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION)).toBe('0.2.0');
    await desktopManifestRes.arrayBuffer();

    const headNodeRes = await app.request(
      '/api/enroll/v2/node-artifact?serverId=srv-win-legacy&os=win&arch=x64&asset=node',
      { method: 'HEAD', headers: { authorization: `Bearer ${tokenLegacy}` } },
    );
    expect(headNodeRes.status).toBe(200);
    expect(headNodeRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION)).toBe('0.2.0');
    expect(headNodeRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.SHA256)).toBe(sha256(transBundle.nodeBytes));

    // Missing DB os/daemon_version on Windows controlled request also hits transition (fail-safe).
    const missingVerNodeRes = await app.request(
      '/api/enroll/v2/node-artifact?serverId=srv-win-missing&os=win&arch=x64&asset=node',
      { headers: { authorization: `Bearer ${tokenMissingVer}` } },
    );
    expect(missingVerNodeRes.status).toBe(200);
    expect(missingVerNodeRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION)).toBe('0.2.0');
    await missingVerNodeRes.arrayBuffer();

    // External redirect without IMCODES_WINDOWS_TRANSITION_R2_PREFIX skips latest R2 channel
    // and pins GitHub release redirect strictly to controlled-node-v0.2.0 (NOT controlled-node-v0.3.0).
    const redirectRes = await app.request(
      '/api/enroll/v2/node-artifact?serverId=srv-win-legacy&os=win&arch=x64&asset=node',
      {
        headers: {
          authorization: `Bearer ${tokenLegacy}`,
          [CONTROLLED_NODE_ARTIFACT_HEADERS.EXTERNAL_REDIRECT]: CONTROLLED_NODE_EXTERNAL_REDIRECT_OPT_IN,
        },
      },
    );
    expect(redirectRes.status).toBe(302);
    expect(redirectRes.headers.get('location')).toBe(
      'https://github.com/im4codes/imcodes/releases/download/controlled-node-v0.2.0/imcodes-node-win-x64.exe',
    );
    expect(redirectRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION)).toBe('0.2.0');

    // External redirect WITH IMCODES_WINDOWS_TRANSITION_R2_PREFIX uses the transitional R2 prefix.
    process.env.IMCODES_WINDOWS_TRANSITION_R2_PREFIX = 'win-transition/v0.2.0';
    const r2TransitionRedirectRes = await app.request(
      '/api/enroll/v2/node-artifact?serverId=srv-win-legacy&os=win&arch=x64&asset=node',
      {
        headers: {
          authorization: `Bearer ${tokenLegacy}`,
          [CONTROLLED_NODE_ARTIFACT_HEADERS.EXTERNAL_REDIRECT]: CONTROLLED_NODE_EXTERNAL_REDIRECT_OPT_IN,
        },
      },
    );
    expect(r2TransitionRedirectRes.status).toBe(302);
    expect(r2TransitionRedirectRes.headers.get('location')).toContain(
      'https://dl.example.test/win-transition/v0.2.0/master/imcodes-node-win-x64.exe?v=',
    );

    // 2. Without a connected local WsBridge, online / active-gen / >= minVersion DB rows MUST fail closed with retryable 503 (never latest).
    for (const [sid, tok] of [
      ['srv-win-hop2', tokenHop2],
      ['srv-win-unproven-hop2', tokenUnprovenHop2],
      ['srv-win-offline-stale-gen', tokenOfflineStaleGenHop2],
    ] as const) {
      const noBridgeRes = await app.request(
        `/api/enroll/v2/node-artifact?serverId=${sid}&os=win&arch=x64&asset=node`,
        { headers: { authorization: `Bearer ${tok}` } },
      );
      expect(noBridgeRes.status).toBe(503);
      expect(await noBridgeRes.json()).toEqual({ error: WINDOWS_TRANSITION_UNAVAILABLE_ERROR });
    }

    // Confirmed offline DB row (status === 'offline' AND controlled_transition_auth_generation === null) fails safe to transitional 0.2.0 (never 0.3.0).
    const confirmedOfflineRes = await app.request(
      '/api/enroll/v2/node-artifact?serverId=srv-win-offline-hop2&os=win&arch=x64&asset=node',
      { headers: { authorization: `Bearer ${tokenOfflineHop2}` } },
    );
    expect(confirmedOfflineRes.status).toBe(200);
    expect(confirmedOfflineRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION)).toBe('0.2.0');
    await confirmedOfflineRes.arrayBuffer();

    // Connect srv-win-hop2 to this pod's live WsBridge with 0.2.0 -> proven active connection receives 0.3.0 (latest), as does Full daemon.
    const hop2Bridge = WsBridge.get('srv-win-hop2');
    bridgesToCleanup.push(hop2Bridge);
    const wsHop2 = new MockWs();
    hop2Bridge.handleDaemonConnection(
      wsHop2 as never,
      mockDb,
      { JWT_SIGNING_KEY: JWT_KEY, BOT_ENCRYPTION_KEY: '0'.repeat(32) } as Env,
    );
    wsHop2.emit('message', Buffer.from(JSON.stringify({
      type: 'auth',
      serverId: 'srv-win-hop2',
      token: tokenHop2,
      daemonVersion: '0.2.0',
      nodeRole: NODE_ROLE.CONTROLLED,
      os: CONTROLLED_NODE_OS_WIN,
      arch: 'x64',
      abiProfile: CONTROLLED_NODE_ABI_MODERN,
      capabilities: [CONTROLLED_NODE_SAFE_SELF_UPGRADE_CAPABILITY],
    })));
    await waitForPostAuthUpgradeArmed(hop2Bridge);

    const hop2Res = await app.request(
      '/api/enroll/v2/node-artifact?serverId=srv-win-hop2&os=win&arch=x64&asset=node',
      { headers: { authorization: `Bearer ${tokenHop2}` } },
    );
    expect(hop2Res.status).toBe(200);
    expect(hop2Res.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION)).toBe('0.3.0');
    expect(Buffer.from(await hop2Res.arrayBuffer())).toEqual(latestBundle.nodeBytes);

    const fullRes = await app.request(
      '/api/enroll/v2/node-artifact?serverId=srv-win-full&os=win&arch=x64&asset=node',
      { headers: { authorization: `Bearer ${tokenFullWin}` } },
    );
    expect(fullRes.status).toBe(200);
    expect(fullRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION)).toBe('0.3.0');
    await fullRes.arrayBuffer();

    // 3. Remove transitional dir -> legacy node fails closed with 503 transitional_artifact_unavailable (NEVER 0.3.0),
    // while Hop 2 still downloads 0.3.0 normally.
    rmSync(transitionDir, { recursive: true, force: true });
    for (const asset of [
      CONTROLLED_NODE_ARTIFACT_ASSETS.NODE,
      CONTROLLED_NODE_ARTIFACT_ASSETS.COMPUTER_USE_HELPER,
      CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER,
      CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER_MANIFEST,
      CONTROLLED_NODE_ARTIFACT_ASSETS.DESKTOP_RELEASE_MANIFEST,
    ]) {
      const failRes = await app.request(
        `/api/enroll/v2/node-artifact?serverId=srv-win-legacy&os=win&arch=x64&asset=${asset}`,
        { headers: { authorization: `Bearer ${tokenLegacy}` } },
      );
      expect(failRes.status).toBe(503);
      expect(await failRes.json()).toEqual({ error: WINDOWS_TRANSITION_UNAVAILABLE_ERROR });
    }

    const hop2StillOk = await app.request(
      '/api/enroll/v2/node-artifact?serverId=srv-win-hop2&os=win&arch=x64&asset=node',
      { headers: { authorization: `Bearer ${tokenHop2}` } },
    );
    expect(hop2StillOk.status).toBe(200);
    expect(hop2StillOk.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION)).toBe('0.3.0');
    await hop2StillOk.arrayBuffer();
  });

  it('enforces two-hop WsBridge auto-upgrade (Hop 1 -> transition, Hop 2 -> latest), blocks forced latest target, and distinguishes machines/upgrade routes', async () => {
    const mainDir = makeTempDir();
    writeFullWindowsBundle(mainDir, '0.3.0', { signer: LATEST_SIGNER });
    const transitionDir = join(mainDir, WINDOWS_TRANSITION_SUBDIR);
    writeFullWindowsBundle(transitionDir, '0.2.0', { signer: TRANSITION_SIGNER });

    process.env.IMCODES_NODE_EXE_DIR = mainDir;
    process.env.APP_VERSION = '0.3.0';
    process.env.IMCODES_WINDOWS_TRANSITION_MIN_VERSION = '0.2.0';

    const ownerId = 'owner-win-trans';
    const legacyId = 'srv-bridge-legacy';
    const hop2Id = 'srv-bridge-hop2';
    const legacyToken = 'tok-bridge-legacy';
    const hop2Token = 'tok-bridge-hop2';
    let persistedLegacyVersion: string | null = '0.1.5';

    const rows = [
      {
        id: legacyId,
        user_id: ownerId,
        node_id: '1122334455',
        ref_name: 'win-legacy',
        display_name: 'Win Legacy',
        status: 'online',
        node_role: NODE_ROLE.CONTROLLED,
        host_server_id: null,
        token_hash: sha256Hex(legacyToken),
        last_heartbeat_at: Date.now(),
        controlled_transition_auth_generation: null,
        exec_enabled: true,
        os: CONTROLLED_NODE_OS_WIN,
        arch: 'x64',
        abi_profile: CONTROLLED_NODE_ABI_MODERN,
        get daemon_version() { return persistedLegacyVersion; },
        set daemon_version(v: string | null) { persistedLegacyVersion = v; },
        revoked_at: null,
        auto_unlock_configured: false,
        controlled_capabilities: [],
        controlled_upgrade_status: CONTROLLED_NODE_UPGRADE_STATUS.CURRENT,
        controlled_upgrade_target_version: null,
        controlled_upgrade_reason: null,
        controlled_worker_refresh_attempt_id: null,
        controlled_worker_refresh_phase: null,
        controlled_worker_refresh_installed_version: null,
        controlled_worker_refresh_target_version: null,
        controlled_worker_refresh_artifact_sha256: null,
        controlled_worker_refresh_reason: null,
        controlled_worker_refresh_recorded_at: null,
        remote_desktop_host_id: null,
        team_ids: [],
        team_names: [],
        access_role: 'owner',
        access_source: 'owner',
        exec_granted: false,
        can_rename: true,
        access_expires_at: null,
      },
      {
        id: hop2Id,
        user_id: ownerId,
        node_id: '6677889900',
        ref_name: 'win-hop2',
        display_name: 'Win Hop2',
        status: 'online',
        node_role: NODE_ROLE.CONTROLLED,
        host_server_id: null,
        token_hash: sha256Hex(hop2Token),
        last_heartbeat_at: Date.now(),
        controlled_transition_auth_generation: 'verified-hop2-gen',
        exec_enabled: true,
        os: CONTROLLED_NODE_OS_WIN,
        arch: 'x64',
        abi_profile: CONTROLLED_NODE_ABI_MODERN,
        daemon_version: '0.2.0',
        revoked_at: null,
        auto_unlock_configured: false,
        controlled_capabilities: [],
        controlled_upgrade_status: CONTROLLED_NODE_UPGRADE_STATUS.CURRENT,
        controlled_upgrade_target_version: null,
        controlled_upgrade_reason: null,
        controlled_worker_refresh_attempt_id: null,
        controlled_worker_refresh_phase: null,
        controlled_worker_refresh_installed_version: null,
        controlled_worker_refresh_target_version: null,
        controlled_worker_refresh_artifact_sha256: null,
        controlled_worker_refresh_reason: null,
        controlled_worker_refresh_recorded_at: null,
        remote_desktop_host_id: null,
        team_ids: [],
        team_names: [],
        access_role: 'owner',
        access_source: 'owner',
        exec_granted: false,
        can_rename: true,
        access_expires_at: null,
      },
    ];

    const mockDb = {
      query: async () => rows,
      queryOne: async (sql: string, params: unknown[] = []) => {
        if (!sql.includes('FROM servers') && sql.includes('FROM users')) {
          return { id: ownerId, status: 'active', role: 'member', password_updated_at: null };
        }
        const row = rows.find((r) => params.includes(r.id)) ?? null;
        if (!row) return null;
        if (sql.includes('owner_status')) {
          return { ...row, owner_status: 'active', actor_status: 'active' };
        }
        return row;
      },
      execute: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('daemon_version') && typeof params[params.length - 1] === 'string') {
          const target = rows.find((r) => r.id === params[params.length - 1]);
          if (target && typeof params[1] === 'string') {
            target.daemon_version = params[1];
          }
        }
        return { changes: 1 };
      },
    } as unknown as Database;

    const app = new Hono<{ Bindings: Env }>();
    app.onError((err, c) => {
      throw err;
    });
    app.use('*', async (c, next) => {
      c.env = {
        DB: mockDb,
        JWT_SIGNING_KEY: JWT_KEY,
        SERVER_URL: 'https://deck.example.com',
      } as unknown as Env;
      await next();
    });
    app.route('/api/machines', machinesRoutes);
    app.route('/api/server', serverRoutes);
    const authHeaders = {
      authorization: `Bearer ${signJwt({ sub: ownerId, type: 'web' }, JWT_KEY, 3600)}`,
    };

    // 1. Seed a stale offline request targeting 0.3.0 BEFORE the legacy node authenticates.
    // On auth with 0.1.5, syncControlledNodeArtifactAvailability must clear it instead of flushing 0.3.0!
    const bridge = WsBridge.get(legacyId);
    bridgesToCleanup.push(bridge);
    bridge.requestDaemonUpgrade({ targetVersion: '0.3.0', source: DAEMON_UPGRADE_SOURCE.MANUAL });

    vi.useFakeTimers();
    const ws1 = new MockWs();
    const wsEnv = { JWT_SIGNING_KEY: JWT_KEY, BOT_ENCRYPTION_KEY: '0'.repeat(32) } as Env;
    bridge.handleDaemonConnection(ws1 as never, mockDb, wsEnv);
    ws1.emit('message', Buffer.from(JSON.stringify({
      type: 'auth',
      serverId: legacyId,
      token: legacyToken,
      daemonVersion: '0.1.5',
      nodeRole: NODE_ROLE.CONTROLLED,
      os: CONTROLLED_NODE_OS_WIN,
      arch: 'x64',
      abiProfile: CONTROLLED_NODE_ABI_MODERN,
      capabilities: [CONTROLLED_NODE_SAFE_SELF_UPGRADE_CAPABILITY],
    })));
    await waitForPostAuthUpgradeArmed(bridge);

    // Direct request trying to force 0.3.0 must be rejected fail-closed.
    const forcedLatest = bridge.requestDaemonUpgrade({
      targetVersion: '0.3.0',
      source: DAEMON_UPGRADE_SOURCE.MANUAL,
    });
    expect(forcedLatest.ok).toBe(false);
    expect(forcedLatest.reason).toBe(WINDOWS_TRANSITION_UNAVAILABLE_ERROR);

    // Advance virtual clock past post-auth stagger and check auto-upgrade targeted 0.2.0 (NOT 0.3.0).
    await vi.advanceTimersByTimeAsync(controlledNodeUpgradeStaggerMs(legacyId) + 30);
    vi.useRealTimers();
    const hop1Upgrades = ws1.sentMessages().filter((m) => m.type === 'daemon.upgrade');
    expect(hop1Upgrades).toHaveLength(1);
    expect(hop1Upgrades[0]?.targetVersion).toBe('0.2.0');

    // Manual route POST /api/machines/:serverId/upgrade also targets 0.2.0 for legacy node and 0.3.0 for hop2 node
    const manualLegacyRes = await app.request(`/api/machines/${legacyId}/upgrade`, {
      method: 'POST',
      headers: authHeaders,
    });
    expect(manualLegacyRes.status).toBe(200);
    expect((await manualLegacyRes.json() as Record<string, unknown>).targetVersion).toBe('0.2.0');

    // Without a connected local WsBridge, POST /api/server/:hop2Id/upgrade refuses to trust DB 0.2.0 alone (503).
    const noBridgeHop2Res = await app.request(`/api/server/${hop2Id}/upgrade`, {
      method: 'POST',
      headers: authHeaders,
    });
    expect(noBridgeHop2Res.status).toBe(503);
    expect(await noBridgeHop2Res.json()).toEqual({ error: WINDOWS_TRANSITION_UNAVAILABLE_ERROR });

    // Once hop2Id connects its live WS with 0.2.0 and DB sync commits, POST /api/server/:hop2Id/upgrade targets 0.3.0.
    const manualHop2Bridge = WsBridge.get(hop2Id);
    bridgesToCleanup.push(manualHop2Bridge);
    const wsManualHop2 = new MockWs();
    manualHop2Bridge.handleDaemonConnection(wsManualHop2 as never, mockDb, wsEnv);
    wsManualHop2.emit('message', Buffer.from(JSON.stringify({
      type: 'auth',
      serverId: hop2Id,
      token: hop2Token,
      daemonVersion: '0.2.0',
      nodeRole: NODE_ROLE.CONTROLLED,
      os: CONTROLLED_NODE_OS_WIN,
      arch: 'x64',
      abiProfile: CONTROLLED_NODE_ABI_MODERN,
      capabilities: [CONTROLLED_NODE_SAFE_SELF_UPGRADE_CAPABILITY],
    })));
    await waitForPostAuthUpgradeArmed(manualHop2Bridge);
    const manualHop2Res = await app.request(`/api/server/${hop2Id}/upgrade`, {
      method: 'POST',
      headers: authHeaders,
    });
    expect(manualHop2Res.status).toBe(200);
    expect((await manualHop2Res.json() as Record<string, unknown>).targetVersion).toBe('0.3.0');
    manualHop2Bridge.dispose();

    // Hop 2 reconnect after upgrading to 0.2.0: must now auto-upgrade to 0.3.0!
    vi.useFakeTimers();
    const ws2 = new MockWs();
    bridge.handleDaemonConnection(ws2 as never, mockDb, wsEnv);
    ws2.emit('message', Buffer.from(JSON.stringify({
      type: 'auth',
      serverId: legacyId,
      token: legacyToken,
      daemonVersion: '0.2.0',
      nodeRole: NODE_ROLE.CONTROLLED,
      os: CONTROLLED_NODE_OS_WIN,
      arch: 'x64',
      abiProfile: CONTROLLED_NODE_ABI_MODERN,
      capabilities: [CONTROLLED_NODE_SAFE_SELF_UPGRADE_CAPABILITY],
    })));
    await waitForPostAuthUpgradeArmed(bridge);
    await vi.advanceTimersByTimeAsync(controlledNodeUpgradeStaggerMs(legacyId) + 30);
    vi.useRealTimers();

    const hop2Upgrades = ws2.sentMessages().filter((m) => m.type === 'daemon.upgrade');
    expect(hop2Upgrades).toHaveLength(1);
    expect(hop2Upgrades[0]?.targetVersion).toBe('0.3.0');

    // GET /api/machines with transitional dir removed must keep cache entries separate between legacy (<0.2.0) and hop2 (>=0.2.0)
    persistedLegacyVersion = '0.1.5';
    rows[0]!.controlled_transition_auth_generation = null;
    bridge.dispose();
    rmSync(transitionDir, { recursive: true, force: true });

    const listRes = await app.request('/api/machines', { headers: authHeaders });
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json() as { machines: Array<Record<string, unknown>> };
    const legacyView = listBody.machines.find((m) => m.serverId === legacyId)!;
    const hop2View = listBody.machines.find((m) => m.serverId === hop2Id)!;
    expect(legacyView.updateAvailable).toBeUndefined();
    expect(hop2View.updateAvailable).toBe(true);

    // Upgrade endpoints return 409 transitional_artifact_unavailable for legacy node when transitional dir is missing
    const legacyFailMachineRes = await app.request(`/api/machines/${legacyId}/upgrade`, {
      method: 'POST',
      headers: authHeaders,
    });
    expect(legacyFailMachineRes.status).toBe(409);
    expect(await legacyFailMachineRes.json()).toEqual({ error: WINDOWS_TRANSITION_UNAVAILABLE_ERROR });

    const legacyFailServerRes = await app.request(`/api/server/${legacyId}/upgrade`, {
      method: 'POST',
      headers: authHeaders,
    });
    expect(legacyFailServerRes.status).toBe(409);
    expect(await legacyFailServerRes.json()).toEqual({ error: WINDOWS_TRANSITION_UNAVAILABLE_ERROR });
  });

  it('rejects wrong GitHub tags / mutable R2 prefixes, helper tampering, missing manifests, win32 OS rows, null/invalid auth versions, and clears stale DB versions on auth without version', async () => {
    const mainDir = makeTempDir();
    writeFullWindowsBundle(mainDir, '0.3.0', { signer: LATEST_SIGNER });
    const transitionDir = join(mainDir, WINDOWS_TRANSITION_SUBDIR);
    const transBundle = writeFullWindowsBundle(transitionDir, '0.2.0', { signer: TRANSITION_SIGNER });

    process.env.IMCODES_NODE_EXE_DIR = mainDir;
    process.env.APP_VERSION = '0.3.0';
    process.env.IMCODES_WINDOWS_TRANSITION_MIN_VERSION = '0.2.0';
    process.env.CONTROLLED_NODE_ARTIFACT_GITHUB_REPO = 'im4codes/imcodes';
    process.env.CONTROLLED_NODE_ARTIFACT_R2_BASE_URL = 'https://dl.example.test';

    const win32Id = 'srv-win32-alias';
    const win32Token = 'tok-win32-alias';
    let win32DbVersion: string | null = '0.2.0';
    const win32Server = {
      id: win32Id,
      user_id: 'owner-1',
      node_id: '7788990011',
      ref_name: 'win32-alias',
      display_name: 'Win32 Alias',
      status: 'online',
      token_hash: sha256Hex(win32Token),
      node_role: NODE_ROLE.CONTROLLED,
      revoked_at: null,
      os: 'win32',
      arch: 'x64',
      abi_profile: CONTROLLED_NODE_ABI_MODERN,
      get daemon_version() { return win32DbVersion; },
      set daemon_version(v: string | null) { win32DbVersion = v; },
      owner_status: 'active',
    };

    const mockDb = {
      query: async () => [],
      queryOne: async (_sql: string, params: unknown[] = []) => (
        params.includes(win32Id) ? win32Server : null
      ),
      execute: async (sql: string, params: unknown[] = []) => {
        // Mirror SQL semantics in updateServerHeartbeat accurately:
        // `daemon_version = $3` when clearDaemonVersion is true, `COALESCE($3, daemon_version)` otherwise.
        if (sql.includes('UPDATE servers SET last_heartbeat_at')) {
          const nextVer = typeof params[2] === 'string' ? params[2] : null;
          if (sql.includes('daemon_version = $3,')) {
            win32DbVersion = nextVer;
          } else if (nextVer !== null) {
            win32DbVersion = nextVer;
          }
        }
        return { changes: 1 };
      },
    } as unknown as Database;

    // Verify updateServerHeartbeat itself clears vs preserves daemon_version based on clearDaemonVersion option.
    await updateServerHeartbeat(mockDb, win32Id, undefined, ['cap'], 'x64');
    expect(win32DbVersion).toBe('0.2.0');
    await updateServerHeartbeat(mockDb, win32Id, null, ['cap'], 'x64', { clearDaemonVersion: true });
    expect(win32DbVersion).toBeNull();
    win32DbVersion = '0.2.0';

    const app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      c.env = { DB: mockDb } as unknown as Env;
      await next();
    });
    app.route('/api/enroll', createEnrollRoutes(new ArtifactCatalog()));

    // 1. Re-authenticate stored 'win32' node WITHOUT daemonVersion while DB previously had '0.2.0':
    // WS must normalize 'win32' -> 'win', clear stale DB '0.2.0' to null, and dispatch Step 1 (0.2.0) even with null version!
    const bridge = WsBridge.get(win32Id);
    bridgesToCleanup.push(bridge);
    const wsEnv = { JWT_SIGNING_KEY: JWT_KEY, BOT_ENCRYPTION_KEY: '0'.repeat(32) } as Env;

    vi.useFakeTimers();
    const wsMissing = new MockWs();
    bridge.handleDaemonConnection(wsMissing as never, mockDb, wsEnv);
    wsMissing.emit('message', Buffer.from(JSON.stringify({
      type: 'auth',
      serverId: win32Id,
      token: win32Token,
      // Intentionally omit daemonVersion!
      capabilities: [CONTROLLED_NODE_SAFE_SELF_UPGRADE_CAPABILITY],
    })));
    await waitForPostAuthUpgradeArmed(bridge);
    expect(win32DbVersion).toBeNull();

    await vi.advanceTimersByTimeAsync(controlledNodeUpgradeStaggerMs(win32Id) + 30);
    vi.useRealTimers();
    const firstHopNullUpgrades = wsMissing.sentMessages().filter((m) => m.type === 'daemon.upgrade');
    expect(firstHopNullUpgrades).toHaveLength(1);
    expect(firstHopNullUpgrades[0]?.targetVersion).toBe('0.2.0');

    // Disconnect bridge (simulating cross-pod HTTP request where WsBridge.find returns undefined):
    // DB must now hold null (not stale 0.2.0), so HTTP /v2/node-artifact STILL serves 0.2.0 for ALL 5 assets on 'win32'!
    bridge.dispose();
    for (const asset of [
      CONTROLLED_NODE_ARTIFACT_ASSETS.NODE,
      CONTROLLED_NODE_ARTIFACT_ASSETS.COMPUTER_USE_HELPER,
      CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER,
      CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER_MANIFEST,
      CONTROLLED_NODE_ARTIFACT_ASSETS.DESKTOP_RELEASE_MANIFEST,
    ]) {
      const res = await app.request(
        `/api/enroll/v2/node-artifact?serverId=${win32Id}&os=win&arch=x64&asset=${asset}`,
        { headers: { authorization: `Bearer ${win32Token}` } },
      );
      expect(res.status).toBe(200);
      if (asset !== CONTROLLED_NODE_ARTIFACT_ASSETS.COMPUTER_USE_HELPER) {
        expect(res.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION)).toBe('0.2.0');
      }
      await res.arrayBuffer();
    }

    // 2. Unparseable daemonVersion on 'win32' controlled node also dispatches Step 1 via WS auto-upgrade.
    const bridgeInvalid = WsBridge.get(win32Id);
    bridgesToCleanup.push(bridgeInvalid);
    vi.useFakeTimers();
    const wsInvalid = new MockWs();
    bridgeInvalid.handleDaemonConnection(wsInvalid as never, mockDb, wsEnv);
    wsInvalid.emit('message', Buffer.from(JSON.stringify({
      type: 'auth',
      serverId: win32Id,
      token: win32Token,
      daemonVersion: 'broken-local-build',
      capabilities: [CONTROLLED_NODE_SAFE_SELF_UPGRADE_CAPABILITY],
    })));
    await waitForPostAuthUpgradeArmed(bridgeInvalid);
    await vi.advanceTimersByTimeAsync(controlledNodeUpgradeStaggerMs(win32Id) + 30);
    vi.useRealTimers();
    const invalidVerUpgrades = wsInvalid.sentMessages().filter((m) => m.type === 'daemon.upgrade');
    expect(invalidVerUpgrades).toHaveLength(1);
    expect(invalidVerUpgrades[0]?.targetVersion).toBe('0.2.0');
    bridgeInvalid.dispose();

    // 3. Wrong IMCODES_WINDOWS_TRANSITION_GITHUB_TAG ('latest' / 'controlled-node-v0.3.0') & forbidden R2 prefix ('master'):
    // MUST NOT redirect to latest; falls back strictly to verified local 0.2.0 archive!
    for (const badTag of ['latest', 'controlled-node-v0.3.0']) {
      process.env.IMCODES_WINDOWS_TRANSITION_GITHUB_TAG = badTag;
      process.env.IMCODES_WINDOWS_TRANSITION_R2_PREFIX = 'master';
      const fallbackRes = await app.request(
        `/api/enroll/v2/node-artifact?serverId=${win32Id}&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.NODE}`,
        {
          headers: {
            authorization: `Bearer ${win32Token}`,
            [CONTROLLED_NODE_ARTIFACT_HEADERS.EXTERNAL_REDIRECT]: CONTROLLED_NODE_EXTERNAL_REDIRECT_OPT_IN,
          },
        },
      );
      expect(fallbackRes.status).toBe(200);
      expect(fallbackRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION)).toBe('0.2.0');
      expect(Buffer.from(await fallbackRes.arrayBuffer())).toEqual(transBundle.nodeBytes);
    }
    delete process.env.IMCODES_WINDOWS_TRANSITION_GITHUB_TAG;
    delete process.env.IMCODES_WINDOWS_TRANSITION_R2_PREFIX;

    // 4. Helper-only tampering in transitional archive -> ALL HTTP GET/HEAD assets (including external redirect!) fail closed with 503.
    const helperFile = join(
      transitionDir,
      'computer-use-helper',
      'win32-x64',
      controlledNodeComputerUseHelperFilename(CONTROLLED_NODE_OS_WIN),
    );
    writeFileSync(helperFile, Buffer.from('tampered-helper-bytes-not-in-manifest'));
    for (const method of ['GET', 'HEAD'] as const) {
      const helperTamperRes = await app.request(
        `/api/enroll/v2/node-artifact?serverId=${win32Id}&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.COMPUTER_USE_HELPER}`,
        {
          method,
          headers: {
            authorization: `Bearer ${win32Token}`,
            [CONTROLLED_NODE_ARTIFACT_HEADERS.EXTERNAL_REDIRECT]: CONTROLLED_NODE_EXTERNAL_REDIRECT_OPT_IN,
          },
        },
      );
      expect(helperTamperRes.status).toBe(503);
      if (method === 'GET') {
        expect(await helperTamperRes.json()).toEqual({ error: WINDOWS_TRANSITION_UNAVAILABLE_ERROR });
      }
      const nodeBlockedToo = await app.request(
        `/api/enroll/v2/node-artifact?serverId=${win32Id}&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.NODE}`,
        { method, headers: { authorization: `Bearer ${win32Token}` } },
      );
      expect(nodeBlockedToo.status).toBe(503);
    }

    // 5. Complete newer release (0.3.0) placed in transitional dir -> 503 on GET & HEAD!
    writeFullWindowsBundle(transitionDir, '0.3.0', { signer: TRANSITION_SIGNER });
    invalidateReleaseArtifactsManifestCache(transitionDir);
    const newerRedirectRes = await app.request(
      `/api/enroll/v2/node-artifact?serverId=${win32Id}&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.NODE}`,
      {
        headers: {
          authorization: `Bearer ${win32Token}`,
          [CONTROLLED_NODE_ARTIFACT_HEADERS.EXTERNAL_REDIRECT]: CONTROLLED_NODE_EXTERNAL_REDIRECT_OPT_IN,
        },
      },
    );
    expect(newerRedirectRes.status).toBe(503);
    expect(await newerRedirectRes.json()).toEqual({ error: WINDOWS_TRANSITION_UNAVAILABLE_ERROR });
  });

  it('accepts real generateControlledNodeManifest output (no per-helper version), pins worker manifest + VD digests, rejects overlapping R2 prefixes, and scopes DB clear with retry', async () => {
    const mainDir = makeTempDir();
    writeFullWindowsBundle(mainDir, '0.3.0', { signer: LATEST_SIGNER });
    const transitionDir = join(mainDir, WINDOWS_TRANSITION_SUBDIR);
    const transBundle = writeFullWindowsBundle(transitionDir, '0.2.0', {
      signer: TRANSITION_SIGNER,
      includeReleaseArtifactsManifest: false,
    });
    // Generate release-artifacts-manifest.json using the real production generator!
    const generated = generateControlledNodeReleaseManifest({
      artifactsDir: transitionDir,
      version: '0.2.0',
    });
    expect(generated.manifest.version).toBe('0.2.0');
    expect(generated.manifest.artifacts['computer-use-helper:win:x64']?.version).toBeUndefined();
    expect(generated.manifest.artifacts['remote-desktop-worker-manifest:win:x64']?.version).toBe('0.2.0');
    expect(generated.manifest.artifacts['remote-desktop-virtual-display:win:x64']?.version).toBe('0.2.0');

    process.env.IMCODES_NODE_EXE_DIR = mainDir;
    process.env.APP_VERSION = '0.3.0';
    process.env.IMCODES_WINDOWS_TRANSITION_MIN_VERSION = '0.2.0';
    process.env.CONTROLLED_NODE_ARTIFACT_GITHUB_REPO = 'im4codes/imcodes';
    process.env.CONTROLLED_NODE_ARTIFACT_R2_BASE_URL = 'https://dl.example.test';
    process.env.CONTROLLED_NODE_ARTIFACT_R2_PREFIX = 'releases';

    const catalog = new ArtifactCatalog();
    // 1. WS availability accepts real generator output where computer-use-helper omits entry.version.
    expect(await resolveControlledNodeUpgradeArtifactAvailability({
      os: CONTROLLED_NODE_OS_WIN,
      arch: 'x64',
      abiProfile: CONTROLLED_NODE_ABI_MODERN,
      nodeRole: NODE_ROLE.CONTROLLED,
      daemonVersion: '0.1.0',
      artifactDir: mainDir,
      artifactCatalog: catalog,
    })).toEqual({
      configured: true,
      available: true,
      targetVersion: '0.2.0',
      bridgedToEdge: false,
    });

    const winId = 'srv-gen-win';
    const linuxId = 'srv-gen-linux';
    const winToken = 'tok-gen-win';
    const linuxToken = 'tok-gen-linux';
    let winDbVer: string | null = '0.2.0';
    let winStatus: string = 'online';
    let winLastHeartbeatAt: number = Date.now();
    let winAuthGen: string | null = null;
    let linuxDbVer: string | null = '0.2.0';
    let linuxStatus: string = 'online';
    let linuxLastHeartbeatAt: number = Date.now();
    let linuxAuthGen: string | null = null;
    let failNextDbWrite = false;
    let zeroRowNextDbWrite = false;
    let failNextOfflineStatusWrite = false;
    let holdRemoteDesktopContextQuery: Promise<void> | null = null;
    let holdNextHeartbeatWrite: Promise<void> | null = null;
    let onNextHeartbeatWriteHeld: ((ts: number | null) => void) | null = null;
    let onNextHeartbeatWriteFailed: (() => void) | null = null;
    let onNextOfflineWriteFailed: (() => void) | null = null;
    const waitForCondition = async (predicate: () => boolean, label: string, timeoutMs = 5_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate()) {
        if (Date.now() >= deadline) {
          throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };

    const rows = [
      {
        id: winId,
        user_id: 'owner-1',
        node_id: '8899001122',
        ref_name: 'gen-win',
        display_name: 'Gen Win',
        get status() { return winStatus; },
        set status(v: string) { winStatus = v; },
        get last_heartbeat_at() { return winLastHeartbeatAt; },
        set last_heartbeat_at(v: number) { winLastHeartbeatAt = v; },
        get controlled_transition_auth_generation() { return winAuthGen; },
        set controlled_transition_auth_generation(v: string | null) { winAuthGen = v; },
        token_hash: sha256Hex(winToken),
        node_role: NODE_ROLE.CONTROLLED,
        revoked_at: null,
        os: CONTROLLED_NODE_OS_WIN,
        arch: 'x64',
        abi_profile: CONTROLLED_NODE_ABI_MODERN,
        get daemon_version() { return winDbVer; },
        set daemon_version(v: string | null) { winDbVer = v; },
        owner_status: 'active',
      },
      {
        id: linuxId,
        user_id: 'owner-1',
        node_id: '9900112233',
        ref_name: 'gen-linux',
        display_name: 'Gen Linux',
        get status() { return linuxStatus; },
        set status(v: string) { linuxStatus = v; },
        get last_heartbeat_at() { return linuxLastHeartbeatAt; },
        set last_heartbeat_at(v: number) { linuxLastHeartbeatAt = v; },
        get controlled_transition_auth_generation() { return linuxAuthGen; },
        set controlled_transition_auth_generation(v: string | null) { linuxAuthGen = v; },
        token_hash: sha256Hex(linuxToken),
        node_role: NODE_ROLE.CONTROLLED,
        revoked_at: null,
        os: CONTROLLED_NODE_OS_LINUX,
        arch: 'x64',
        abi_profile: CONTROLLED_NODE_ABI_MODERN,
        get daemon_version() { return linuxDbVer; },
        set daemon_version(v: string | null) { linuxDbVer = v; },
        owner_status: 'active',
      },
    ];

    const mockDb = {
      query: async () => [],
      queryOne: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('remote_desktop_host_endpoints')) {
          if (holdRemoteDesktopContextQuery) await holdRemoteDesktopContextQuery;
          return null;
        }
        return rows.find((r) => params.includes(r.id)) ?? null;
      },
      execute: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('UPDATE servers SET status = $1')) {
          if (failNextOfflineStatusWrite) {
            failNextOfflineStatusWrite = false;
            const cb = onNextOfflineWriteFailed;
            onNextOfflineWriteFailed = null;
            cb?.();
            throw new Error('transient_offline_status_failure');
          }
          const status = params[0];
          const serverId = params[1];
          const target = rows.find((r) => r.id === serverId);
          if (target && typeof status === 'string') {
            target.status = status;
            if (status === 'offline' && sql.includes('controlled_transition_auth_generation')) {
              target.controlled_transition_auth_generation = null;
            }
          }
          return { changes: 1 };
        }
        if (sql.includes('UPDATE servers SET last_heartbeat_at')) {
          if (holdNextHeartbeatWrite) {
            const gate = holdNextHeartbeatWrite;
            holdNextHeartbeatWrite = null;
            const cb = onNextHeartbeatWriteHeld;
            onNextHeartbeatWriteHeld = null;
            cb?.(typeof params[0] === 'number' ? params[0] : null);
            await gate;
          }
          if (failNextDbWrite) {
            failNextDbWrite = false;
            const cb = onNextHeartbeatWriteFailed;
            onNextHeartbeatWriteFailed = null;
            cb?.();
            throw new Error('transient_db_write_failure');
          }
          if (zeroRowNextDbWrite) {
            zeroRowNextDbWrite = false;
            return { changes: 0 };
          }
          const serverId = params[4];
          const nextVer = typeof params[2] === 'string' ? params[2] : null;
          const target = rows.find((r) => r.id === serverId);
          if (
            target
            && typeof params[0] === 'number'
            && typeof target.last_heartbeat_at === 'number'
            && target.last_heartbeat_at > params[0]
          ) {
            return { changes: 0 };
          }
          if (target) {
            if (typeof params[0] === 'number') target.last_heartbeat_at = params[0];
            target.status = 'online';
            if (sql.includes('daemon_version = $3,')) {
              target.daemon_version = nextVer;
            } else if (nextVer !== null) {
              target.daemon_version = nextVer;
            }
            if (sql.includes('controlled_transition_auth_generation = $8')) {
              target.controlled_transition_auth_generation = typeof params[7] === 'string' ? params[7] : null;
            }
          }
        }
        return { changes: 1 };
      },
    } as unknown as Database;

    const app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      c.env = { DB: mockDb } as unknown as Env;
      await next();
    });
    app.route('/api/enroll', createEnrollRoutes(catalog));

    // HTTP GET & HEAD succeed across all Windows assets generated by the real generator (including helper, VD, and legacy v1 worker manifest).
    winDbVer = '0.1.0';
    for (const method of ['GET', 'HEAD'] as const) {
      for (const [asset, extraHeaders] of [
        [CONTROLLED_NODE_ARTIFACT_ASSETS.NODE, {}],
        [CONTROLLED_NODE_ARTIFACT_ASSETS.COMPUTER_USE_HELPER, {}],
        [CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER, { [CONTROLLED_NODE_ARTIFACT_HEADERS.REMOTE_DESKTOP_PROTOCOL_VERSION]: String(REMOTE_DESKTOP_PROTOCOL_VERSION) }],
        [CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER_MANIFEST, { [CONTROLLED_NODE_ARTIFACT_HEADERS.REMOTE_DESKTOP_PROTOCOL_VERSION]: String(REMOTE_DESKTOP_PROTOCOL_VERSION) }],
        [CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER_MANIFEST, {}],
        [CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_VIRTUAL_DISPLAY, {}],
        [CONTROLLED_NODE_ARTIFACT_ASSETS.DESKTOP_RELEASE_MANIFEST, {}],
      ] as Array<[string, Record<string, string>]>) {
        const res = await app.request(
          `/api/enroll/v2/node-artifact?serverId=${winId}&os=win&arch=x64&asset=${asset}`,
          { method, headers: { authorization: `Bearer ${winToken}`, ...extraHeaders } },
        );
        expect(res.status).toBe(200);
        if (method === 'GET') await res.arrayBuffer();
      }
    }

    // 2. R2 prefix overlapping mutable release namespace (same 'releases' or unversioned) is rejected even when remote manifest claims 0.2.0!
    setR2ManifestFetchForTests(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/master/release-artifacts-manifest.json')) {
        return new Response(JSON.stringify({ version: '0.2.0' }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });
    for (const unsafePrefix of ['releases', 'master', 'dev', 'win-transition']) {
      process.env.IMCODES_WINDOWS_TRANSITION_R2_PREFIX = unsafePrefix;
      const redir = await app.request(
        `/api/enroll/v2/node-artifact?serverId=${winId}&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.NODE}`,
        {
          headers: {
            authorization: `Bearer ${winToken}`,
            [CONTROLLED_NODE_ARTIFACT_HEADERS.EXTERNAL_REDIRECT]: CONTROLLED_NODE_EXTERNAL_REDIRECT_OPT_IN,
          },
        },
      );
      expect(redir.status).toBe(302);
      expect(redir.headers.get('location')).toBe(
        'https://github.com/im4codes/imcodes/releases/download/controlled-node-v0.2.0/imcodes-node.exe',
      );
    }

    // Version-pinned non-overlapping R2 prefix IS allowed.
    process.env.IMCODES_WINDOWS_TRANSITION_R2_PREFIX = 'transitions/controlled-node-v0.2.0';
    const safeR2Redir = await app.request(
      `/api/enroll/v2/node-artifact?serverId=${winId}&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.NODE}`,
      {
        headers: {
          authorization: `Bearer ${winToken}`,
          [CONTROLLED_NODE_ARTIFACT_HEADERS.EXTERNAL_REDIRECT]: CONTROLLED_NODE_EXTERNAL_REDIRECT_OPT_IN,
        },
      },
    );
    expect(safeR2Redir.status).toBe(302);
    expect(safeR2Redir.headers.get('location')).toContain(
      'https://dl.example.test/transitions/controlled-node-v0.2.0/master/imcodes-node.exe?v=',
    );
    delete process.env.IMCODES_WINDOWS_TRANSITION_R2_PREFIX;

    // 3. Parseable worker manifest + matching worker/VD digests, but differing from release-artifacts-manifest.json -> 503 for BOTH protocol header & v1 legacy view & VD!
    const workerDir = join(transitionDir, 'remote-desktop-worker', 'win32-x64');
    const workerManifestPath = join(
      workerDir,
      `${REMOTE_DESKTOP_WORKER_FILENAME}${REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}`,
    );
    const parsedWm = JSON.parse(transBundle.workerManifestBytes.toString('utf8')) as Record<string, unknown>;
    parsedWm.toolchain = { ...(parsedWm.toolchain as Record<string, unknown>), cmake: '3.30.1' };
    writeFileSync(workerManifestPath, Buffer.from(JSON.stringify(parsedWm)));
    expect(await resolveControlledNodeUpgradeArtifactAvailability({
      os: CONTROLLED_NODE_OS_WIN,
      arch: 'x64',
      abiProfile: CONTROLLED_NODE_ABI_MODERN,
      nodeRole: NODE_ROLE.CONTROLLED,
      daemonVersion: '0.1.0',
      artifactDir: mainDir,
      artifactCatalog: catalog,
    })).toEqual({ configured: true, available: false, reason: WINDOWS_TRANSITION_UNAVAILABLE_ERROR });
    for (const [asset, hdrs] of [
      [CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER_MANIFEST, { [CONTROLLED_NODE_ARTIFACT_HEADERS.REMOTE_DESKTOP_PROTOCOL_VERSION]: String(REMOTE_DESKTOP_PROTOCOL_VERSION) }],
      [CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_WORKER_MANIFEST, {}],
      [CONTROLLED_NODE_ARTIFACT_ASSETS.REMOTE_DESKTOP_VIRTUAL_DISPLAY, {}],
    ] as Array<[string, Record<string, string>]>) {
      const mismatchRes = await app.request(
        `/api/enroll/v2/node-artifact?serverId=${winId}&os=win&arch=x64&asset=${asset}`,
        { headers: { authorization: `Bearer ${winToken}`, ...hdrs } },
      );
      expect(mismatchRes.status).toBe(503);
      expect(await mismatchRes.json()).toEqual({ error: WINDOWS_TRANSITION_UNAVAILABLE_ERROR });
    }
    // Restore clean manifest so step 4 runs cleanly.
    writeFileSync(workerManifestPath, transBundle.workerManifestBytes);

    // 4. Scoped DB clear preservation & transient first-write failure retry:
    const wsEnv = { JWT_SIGNING_KEY: JWT_KEY, BOT_ENCRYPTION_KEY: '0'.repeat(32) } as Env;
    // (a) Linux controlled node reconnecting without daemonVersion preserves COALESCE DB version ('0.2.0').
    const linuxBridge = WsBridge.get(linuxId);
    bridgesToCleanup.push(linuxBridge);
    const wsLinux = new MockWs();
    linuxBridge.handleDaemonConnection(wsLinux as never, mockDb, wsEnv);
    wsLinux.emit('message', Buffer.from(JSON.stringify({
      type: 'auth',
      serverId: linuxId,
      token: linuxToken,
      capabilities: [CONTROLLED_NODE_SAFE_SELF_UPGRADE_CAPABILITY],
    })));
    await waitForPostAuthUpgradeArmed(linuxBridge);
    expect(linuxDbVer).toBe('0.2.0');
    linuxBridge.dispose();

    // (b) Disabled Windows controlled node reconnecting without daemonVersion preserves DB version ('0.2.0').
    process.env.IMCODES_WINDOWS_TRANSITION_MIN_VERSION = 'off';
    winDbVer = '0.2.0';
    const winUnconfiguredBridge = WsBridge.get(winId);
    bridgesToCleanup.push(winUnconfiguredBridge);
    const wsWinUnconfigured = new MockWs();
    winUnconfiguredBridge.handleDaemonConnection(wsWinUnconfigured as never, mockDb, wsEnv);
    wsWinUnconfigured.emit('message', Buffer.from(JSON.stringify({
      type: 'auth',
      serverId: winId,
      token: winToken,
      capabilities: [CONTROLLED_NODE_SAFE_SELF_UPGRADE_CAPABILITY],
    })));
    await waitForPostAuthUpgradeArmed(winUnconfiguredBridge);
    expect(winDbVer).toBe('0.2.0');
    winUnconfiguredBridge.dispose();

    // (c) Enabled Windows controlled node: transient auth DB write failure keeps DB clear pending & holds upgrade until heartbeat retry clears DB!
    // BEFORE close / offline write completes, DB still holds stale '0.2.0' + status='online' + prior-gen token:
    // neither the local pod NOR an external cross-pod replica without a local WsBridge may deliver 0.3.0 (both return 503).
    process.env.IMCODES_WINDOWS_TRANSITION_MIN_VERSION = '0.2.0';
    winDbVer = '0.2.0';
    winStatus = 'online';
    winLastHeartbeatAt = Date.now();
    winAuthGen = 'stale-prior-gen';
    failNextDbWrite = true;
    const winRetryBridge = WsBridge.get(winId);
    bridgesToCleanup.push(winRetryBridge);
    vi.useFakeTimers();
    const wsWinRetry = new MockWs();
    winRetryBridge.handleDaemonConnection(wsWinRetry as never, mockDb, wsEnv);
    wsWinRetry.emit('message', Buffer.from(JSON.stringify({
      type: 'auth',
      serverId: winId,
      token: winToken,
      capabilities: [CONTROLLED_NODE_SAFE_SELF_UPGRADE_CAPABILITY],
    })));
    await waitForPostAuthUpgradeArmed(winRetryBridge);
    expect(winDbVer).toBe('0.2.0'); // First write failed!
    expect(winStatus).toBe('online');
    expect(winAuthGen).toBe('stale-prior-gen');
    expect(winRetryBridge.isControlledNodeTransitionVersionUnproven()).toBe(true);
    await vi.advanceTimersByTimeAsync(controlledNodeUpgradeStaggerMs(winId) + 30);
    vi.useRealTimers();
    // Must NOT dispatch upgrade while DB still holds stale '0.2.0'!
    expect(wsWinRetry.sentMessages().filter((m) => m.type === 'daemon.upgrade')).toHaveLength(0);

    // Pre-close local pod HTTP returns retryable 503 (never 0.3.0).
    const preCloseLocalFailRes = await app.request(
      `/api/enroll/v2/node-artifact?serverId=${winId}&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.NODE}`,
      { headers: { authorization: `Bearer ${winToken}` } },
    );
    expect(preCloseLocalFailRes.status).toBe(503);
    expect(await preCloseLocalFailRes.json()).toEqual({ error: WINDOWS_TRANSITION_UNAVAILABLE_ERROR });

    // Pre-close cross-pod replica (no local WsBridge while prior-gen + online + 0.2.0 still sit in DB) MUST ALSO return 503 (never 0.3.0).
    const findSpyBeforeClose = vi.spyOn(WsBridge, 'find').mockReturnValueOnce(undefined);
    try {
      const preCloseCrossPodRes = await app.request(
        `/api/enroll/v2/node-artifact?serverId=${winId}&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.NODE}`,
        { headers: { authorization: `Bearer ${winToken}` } },
      );
      expect(preCloseCrossPodRes.status).toBe(503);
      expect(await preCloseCrossPodRes.json()).toEqual({ error: WINDOWS_TRANSITION_UNAVAILABLE_ERROR });
    } finally {
      findSpyBeforeClose.mockRestore();
    }

    // Just-disconnected before offline DB write completes: cross-pod still sees online + prior-gen -> 503.
    // Once close completes and marks offline + clears controlled_transition_auth_generation -> fail closed to transitional 0.2.0.
    wsWinRetry.emit('close');
    await waitForCondition(() => winStatus === 'offline' && winAuthGen === null, 'failed-auth disconnect cleanup');
    expect(winRetryBridge.isControlledNodeTransitionVersionUnproven()).toBe(true);
    expect(winStatus).toBe('offline');
    expect(winAuthGen).toBeNull();
    const afterFailedAuthDisconnectRes = await app.request(
      `/api/enroll/v2/node-artifact?serverId=${winId}&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.NODE}`,
      { headers: { authorization: `Bearer ${winToken}` } },
    );
    expect(afterFailedAuthDisconnectRes.status).toBe(200);
    expect(afterFailedAuthDisconnectRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION)).toBe('0.2.0');
    await afterFailedAuthDisconnectRes.arrayBuffer();

    // Cross-pod (no local WsBridge) after confirmed offline cleanup also fails closed to transitional 0.2.0.
    winRetryBridge.dispose();
    const crossPodAfterOfflineRes = await app.request(
      `/api/enroll/v2/node-artifact?serverId=${winId}&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.NODE}`,
      { headers: { authorization: `Bearer ${winToken}` } },
    );
    expect(crossPodAfterOfflineRes.status).toBe(200);
    expect(crossPodAfterOfflineRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION)).toBe('0.2.0');
    await crossPodAfterOfflineRes.arrayBuffer();

    // (d) Zero-row DB write ({ changes: 0 }) on WS auth without daemonVersion:
    // BEFORE close / offline write, BOTH local pod and cross-pod replica seeing prior-gen + online + 0.2.0 return 503 (never 0.3.0)!
    winDbVer = '0.2.0';
    winStatus = 'online';
    winLastHeartbeatAt = Date.now();
    winAuthGen = 'stale-prior-gen';
    zeroRowNextDbWrite = true;
    const winZeroRowBridge = WsBridge.get(winId);
    bridgesToCleanup.push(winZeroRowBridge);
    vi.useFakeTimers();
    const wsWinZeroRow = new MockWs();
    winZeroRowBridge.handleDaemonConnection(wsWinZeroRow as never, mockDb, wsEnv);
    wsWinZeroRow.emit('message', Buffer.from(JSON.stringify({
      type: 'auth',
      serverId: winId,
      token: winToken,
      capabilities: [CONTROLLED_NODE_SAFE_SELF_UPGRADE_CAPABILITY],
    })));
    await waitForPostAuthUpgradeArmed(winZeroRowBridge);
    expect(winDbVer).toBe('0.2.0');
    expect(winStatus).toBe('online');
    expect(winAuthGen).toBe('stale-prior-gen');
    expect(winZeroRowBridge.isControlledNodeTransitionVersionUnproven()).toBe(true);
    await vi.advanceTimersByTimeAsync(controlledNodeUpgradeStaggerMs(winId) + 30);
    vi.useRealTimers();
    expect(wsWinZeroRow.sentMessages().filter((m) => m.type === 'daemon.upgrade')).toHaveLength(0);

    // Local HTTP while still connected must return 503 (not 0.3.0).
    const zeroRowLocalRes = await app.request(
      `/api/enroll/v2/node-artifact?serverId=${winId}&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.NODE}`,
      { headers: { authorization: `Bearer ${winToken}` } },
    );
    expect(zeroRowLocalRes.status).toBe(503);
    expect(await zeroRowLocalRes.json()).toEqual({ error: WINDOWS_TRANSITION_UNAVAILABLE_ERROR });

    // Cross-pod replica BEFORE close / offline write (prior-gen + online + 0.2.0 intact in DB) MUST return 503 (not 0.3.0).
    const findSpyZeroPreClose = vi.spyOn(WsBridge, 'find').mockReturnValueOnce(undefined);
    try {
      const zeroRowCrossPodPreCloseRes = await app.request(
        `/api/enroll/v2/node-artifact?serverId=${winId}&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.NODE}`,
        { headers: { authorization: `Bearer ${winToken}` } },
      );
      expect(zeroRowCrossPodPreCloseRes.status).toBe(503);
      expect(await zeroRowCrossPodPreCloseRes.json()).toEqual({ error: WINDOWS_TRANSITION_UNAVAILABLE_ERROR });
    } finally {
      findSpyZeroPreClose.mockRestore();
    }

    // After WS close commits offline + clears auth generation, falls back safely to transitional 0.2.0.
    wsWinZeroRow.emit('close');
    await waitForCondition(() => winStatus === 'offline' && winAuthGen === null, 'zero-row disconnect cleanup');
    expect(winZeroRowBridge.isControlledNodeTransitionVersionUnproven()).toBe(true);
    expect(winStatus).toBe('offline');
    expect(winAuthGen).toBeNull();
    const zeroRowDisconnectedRes = await app.request(
      `/api/enroll/v2/node-artifact?serverId=${winId}&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.NODE}`,
      { headers: { authorization: `Bearer ${winToken}` } },
    );
    expect(zeroRowDisconnectedRes.status).toBe(200);
    expect(zeroRowDisconnectedRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION)).toBe('0.2.0');
    await zeroRowDisconnectedRes.arrayBuffer();

    // Reconnect and recover via heartbeat retry after zero-row auth write -> clears DB version & auth generation and dispatches 0.2.0!
    winDbVer = '0.2.0';
    winStatus = 'online';
    winLastHeartbeatAt = Date.now();
    zeroRowNextDbWrite = true;
    vi.useFakeTimers();
    const winRecoverBridge = WsBridge.get(winId);
    bridgesToCleanup.push(winRecoverBridge);
    const wsWinRecover = new MockWs();
    winRecoverBridge.handleDaemonConnection(wsWinRecover as never, mockDb, wsEnv);
    wsWinRecover.emit('message', Buffer.from(JSON.stringify({
      type: 'auth',
      serverId: winId,
      token: winToken,
      capabilities: [CONTROLLED_NODE_SAFE_SELF_UPGRADE_CAPABILITY],
    })));
    await waitForPostAuthUpgradeArmed(winRecoverBridge);
    await vi.advanceTimersByTimeAsync(controlledNodeUpgradeStaggerMs(winId) + 30);
    vi.useRealTimers();
    expect(wsWinRecover.sentMessages().filter((m) => m.type === 'daemon.upgrade')).toHaveLength(0);

    // Next heartbeat retries clear, sets winDbVer = null, and immediately triggers Step 1 upgrade to 0.2.0!
    wsWinRecover.emit('message', Buffer.from(JSON.stringify({ type: 'heartbeat' })));
    await waitForCondition(
      () => winDbVer === null && winAuthGen === null && !winRecoverBridge.isControlledNodeTransitionVersionUnproven()
        && wsWinRecover.sentMessages().some((m) => m.type === 'daemon.upgrade'),
      'heartbeat retry clear and Step 1 upgrade',
    );
    expect(winDbVer).toBeNull();
    expect(winAuthGen).toBeNull();
    expect(winRecoverBridge.isControlledNodeTransitionVersionUnproven()).toBe(false);
    const afterRetryUpgrades = wsWinRecover.sentMessages().filter((m) => m.type === 'daemon.upgrade');
    expect(afterRetryUpgrades).toHaveLength(1);
    expect(afterRetryUpgrades[0]?.targetVersion).toBe('0.2.0');

    // Verify disconnected replica reading DB now sees null -> serves transitional 0.2.0 (not latest 0.3.0).
    winRecoverBridge.dispose();
    const postDisconnectRes = await app.request(
      `/api/enroll/v2/node-artifact?serverId=${winId}&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.NODE}`,
      { headers: { authorization: `Bearer ${winToken}` } },
    );
    expect(postDisconnectRes.status).toBe(200);
    expect(postDisconnectRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION)).toBe('0.2.0');
    await postDisconnectRes.arrayBuffer();

    // (e) Recovery Path 2: genuine >= minVersion node (0.2.0) reconnects and DB auth write succeeds -> sticky pod holding current verified WS serves latest 0.3.0!
    // Non-sticky cross-pod replica without local WS still returns retryable 503 before offline write, then transitional 0.2.0 after offline cleanup.
    winDbVer = '0.1.0';
    winAuthGen = null;
    const winVerifiedBridge = WsBridge.get(winId);
    bridgesToCleanup.push(winVerifiedBridge);
    vi.useFakeTimers();
    const wsWinVerified = new MockWs();
    winVerifiedBridge.handleDaemonConnection(wsWinVerified as never, mockDb, wsEnv);
    wsWinVerified.emit('message', Buffer.from(JSON.stringify({
      type: 'auth',
      serverId: winId,
      token: winToken,
      daemonVersion: '0.2.0',
      capabilities: [CONTROLLED_NODE_SAFE_SELF_UPGRADE_CAPABILITY],
    })));
    await waitForPostAuthUpgradeArmed(winVerifiedBridge);
    await vi.advanceTimersByTimeAsync(controlledNodeUpgradeStaggerMs(winId) + 30);
    vi.useRealTimers();
    expect(winDbVer).toBe('0.2.0');
    expect(winStatus).toBe('online');
    expect(typeof winAuthGen).toBe('string');
    expect(winAuthGen!.length).toBeGreaterThan(0);
    const hop2WsUpgrades = wsWinVerified.sentMessages().filter((m) => m.type === 'daemon.upgrade');
    expect(hop2WsUpgrades).toHaveLength(1);
    expect(hop2WsUpgrades[0]?.targetVersion).toBe('0.3.0');

    // Sticky pod holding current authenticated WS serves latest 0.3.0!
    const stickyHop2Res = await app.request(
      `/api/enroll/v2/node-artifact?serverId=${winId}&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.NODE}`,
      { headers: { authorization: `Bearer ${winToken}` } },
    );
    expect(stickyHop2Res.status).toBe(200);
    expect(stickyHop2Res.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION)).toBe('0.3.0');
    await stickyHop2Res.arrayBuffer();

    // Non-sticky cross-pod replica (no local bridge) while online/before offline DB write returns retryable 503 (never blindly trusts DB).
    const findSpyCrossPodOnline = vi.spyOn(WsBridge, 'find').mockReturnValueOnce(undefined);
    try {
      const nonStickyOnlineRes = await app.request(
        `/api/enroll/v2/node-artifact?serverId=${winId}&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.NODE}`,
        { headers: { authorization: `Bearer ${winToken}` } },
      );
      expect(nonStickyOnlineRes.status).toBe(503);
      expect(await nonStickyOnlineRes.json()).toEqual({ error: WINDOWS_TRANSITION_UNAVAILABLE_ERROR });
    } finally {
      findSpyCrossPodOnline.mockRestore();
    }

    // Just disconnected before updateServerStatus('offline') writes (transient offline status failure leaves status='online' & active gen) -> cross-pod & local disconnected BOTH return 503.
    const offlineWriteFailed = new Promise<void>((resolve) => {
      onNextOfflineWriteFailed = resolve;
    });
    failNextOfflineStatusWrite = true;
    wsWinVerified.emit('close');
    await offlineWriteFailed;
    await new Promise((resolve) => setImmediate(resolve));
    expect(winStatus).toBe('online');
    expect(typeof winAuthGen).toBe('string');
    const localDisconnectedBeforeOfflineWriteRes = await app.request(
      `/api/enroll/v2/node-artifact?serverId=${winId}&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.NODE}`,
      { headers: { authorization: `Bearer ${winToken}` } },
    );
    expect(localDisconnectedBeforeOfflineWriteRes.status).toBe(503);
    expect(await localDisconnectedBeforeOfflineWriteRes.json()).toEqual({ error: WINDOWS_TRANSITION_UNAVAILABLE_ERROR });

    winVerifiedBridge.dispose();
    const justDisconnectedBeforeOfflineWriteRes = await app.request(
      `/api/enroll/v2/node-artifact?serverId=${winId}&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.NODE}`,
      { headers: { authorization: `Bearer ${winToken}` } },
    );
    expect(justDisconnectedBeforeOfflineWriteRes.status).toBe(503);
    expect(await justDisconnectedBeforeOfflineWriteRes.json()).toEqual({ error: WINDOWS_TRANSITION_UNAVAILABLE_ERROR });

    // After offline cleanup clears status + auth generation -> fail closed to transitional 0.2.0.
    winStatus = 'offline';
    winAuthGen = null;
    const afterCleanupOfflineRes = await app.request(
      `/api/enroll/v2/node-artifact?serverId=${winId}&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.NODE}`,
      { headers: { authorization: `Bearer ${winToken}` } },
    );
    expect(afterCleanupOfflineRes.status).toBe(200);
    expect(afterCleanupOfflineRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION)).toBe('0.2.0');
    await afterCleanupOfflineRes.arrayBuffer();

    // (f) Pre-persist auth window & version-changing heartbeat write failure counterexamples:
    // 1) While auth has already marked connected (`isDaemonConnected() === true` + `daemonVersion === '0.2.0'`)
    //    but reconcile/context OR heartbeat DB write has not yet committed, GET and HEAD MUST return 503 (never latest).
    winDbVer = '0.1.0';
    winStatus = 'offline';
    winAuthGen = null;
    let releaseContextGate!: () => void;
    holdRemoteDesktopContextQuery = new Promise<void>((resolve) => {
      releaseContextGate = resolve;
    });
    let releaseHeartbeatWriteGate!: () => void;
    holdNextHeartbeatWrite = new Promise<void>((resolve) => {
      releaseHeartbeatWriteGate = resolve;
    });
    const winWindowBridge = WsBridge.get(winId);
    bridgesToCleanup.push(winWindowBridge);
    const wsWinWindow = new MockWs();
    winWindowBridge.handleDaemonConnection(wsWinWindow as never, mockDb, wsEnv);
    wsWinWindow.emit('message', Buffer.from(JSON.stringify({
      type: 'auth',
      serverId: winId,
      token: winToken,
      daemonVersion: '0.2.0',
      capabilities: [CONTROLLED_NODE_SAFE_SELF_UPGRADE_CAPABILITY],
    })));
    // Wait until credential lookup succeeded and connection entered sendRemoteDesktopNodeContext (connected=true, DB write not run yet).
    const deadlinePrePersist = Date.now() + 2000;
    while (!winWindowBridge.isDaemonConnected() && Date.now() < deadlinePrePersist) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(winWindowBridge.isDaemonConnected()).toBe(true);
    expect(winWindowBridge.getDaemonVersion()).toBe('0.2.0');
    expect(winWindowBridge.isControlledNodeTransitionVersionConfirmed()).toBe(false);
    for (const method of ['GET', 'HEAD'] as const) {
      const prePersistRes = await app.request(
        `/api/enroll/v2/node-artifact?serverId=${winId}&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.NODE}`,
        { method, headers: { authorization: `Bearer ${winToken}` } },
      );
      expect(prePersistRes.status).toBe(503);
      expect(prePersistRes.headers.get('retry-after')).toBe('5');
      if (method === 'GET') {
        expect(await prePersistRes.json()).toEqual({ error: WINDOWS_TRANSITION_UNAVAILABLE_ERROR });
      }
    }

    // Release context gate -> enters authHeartbeatPersist (DB write still held in flight): GET & HEAD still return 503!
    const prePersistWriteHeld = new Promise<void>((resolve) => {
      onNextHeartbeatWriteHeld = () => resolve();
    });
    releaseContextGate();
    holdRemoteDesktopContextQuery = null;
    await prePersistWriteHeld;
    expect(winWindowBridge.isDaemonConnected()).toBe(true);
    expect(winWindowBridge.isControlledNodeTransitionVersionConfirmed()).toBe(false);
    expect(winDbVer).toBe('0.1.0');
    for (const method of ['GET', 'HEAD'] as const) {
      const inFlightDbRes = await app.request(
        `/api/enroll/v2/node-artifact?serverId=${winId}&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.NODE}`,
        { method, headers: { authorization: `Bearer ${winToken}` } },
      );
      expect(inFlightDbRes.status).toBe(503);
      expect(inFlightDbRes.headers.get('retry-after')).toBe('5');
      if (method === 'GET') {
        expect(await inFlightDbRes.json()).toEqual({ error: WINDOWS_TRANSITION_UNAVAILABLE_ERROR });
      }
    }

    // Release real DB write -> confirmed sync matches (generation, '0.2.0') -> GET & HEAD now serve latest 0.3.0!
    releaseHeartbeatWriteGate();
    holdNextHeartbeatWrite = null;
    await waitForPostAuthUpgradeArmed(winWindowBridge);
    expect(winWindowBridge.isControlledNodeTransitionVersionConfirmed()).toBe(true);
    expect(winDbVer).toBe('0.2.0');
    for (const method of ['GET', 'HEAD'] as const) {
      const afterCommitRes = await app.request(
        `/api/enroll/v2/node-artifact?serverId=${winId}&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.NODE}`,
        { method, headers: { authorization: `Bearer ${winToken}` } },
      );
      expect(afterCommitRes.status).toBe(200);
      expect(afterCommitRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION)).toBe('0.3.0');
      if (method === 'GET') await afterCommitRes.arrayBuffer();
    }

    // 2) Version-changing heartbeat DB write failures:
    // (i) Confirmed '0.2.0' receives heartbeat changing version to '0.1.9', DB write fails -> loses positive confirmation -> 503 (never 0.3.0)!
    const hbDowngradeWriteFailed = new Promise<void>((resolve) => {
      onNextHeartbeatWriteFailed = resolve;
    });
    failNextDbWrite = true;
    wsWinWindow.emit('message', Buffer.from(JSON.stringify({ type: 'heartbeat', daemonVersion: '0.1.9' })));
    await hbDowngradeWriteFailed;
    await waitForCondition(
      () => winWindowBridge.getDaemonVersion() === '0.1.9' && !winWindowBridge.isControlledNodeTransitionVersionConfirmed(),
      'heartbeat downgrade write failure handling',
    );
    expect(winWindowBridge.getDaemonVersion()).toBe('0.1.9');
    expect(winWindowBridge.isControlledNodeTransitionVersionConfirmed()).toBe(false);
    expect(winDbVer).toBe('0.2.0');
    for (const method of ['GET', 'HEAD'] as const) {
      const hbDowngradeFailRes = await app.request(
        `/api/enroll/v2/node-artifact?serverId=${winId}&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.NODE}`,
        { method, headers: { authorization: `Bearer ${winToken}` } },
      );
      expect(hbDowngradeFailRes.status).toBe(503);
      expect(hbDowngradeFailRes.headers.get('retry-after')).toBe('5');
      if (method === 'GET') {
        expect(await hbDowngradeFailRes.json()).toEqual({ error: WINDOWS_TRANSITION_UNAVAILABLE_ERROR });
      }
    }
    // Subsequent heartbeat retry persists '0.1.9' & clears auth gen -> confirmed, serves transitional 0.2.0!
    wsWinWindow.emit('message', Buffer.from(JSON.stringify({ type: 'heartbeat' })));
    await waitForCondition(
      () => winDbVer === '0.1.9' && winAuthGen === null && winWindowBridge.isControlledNodeTransitionVersionConfirmed(),
      'heartbeat downgrade recovery commit',
    );
    expect(winDbVer).toBe('0.1.9');
    expect(winAuthGen).toBeNull();
    expect(winWindowBridge.isControlledNodeTransitionVersionConfirmed()).toBe(true);
    const hbDowngradeRecoveredRes = await app.request(
      `/api/enroll/v2/node-artifact?serverId=${winId}&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.NODE}`,
      { headers: { authorization: `Bearer ${winToken}` } },
    );
    expect(hbDowngradeRecoveredRes.status).toBe(200);
    expect(hbDowngradeRecoveredRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION)).toBe('0.2.0');
    await hbDowngradeRecoveredRes.arrayBuffer();

    // (ii) Confirmed '0.1.9' receives heartbeat changing version to '0.2.1', DB write fails -> 503 (never 0.3.0 until '0.2.1' commits)!
    const hbUpgradeWriteFailed = new Promise<void>((resolve) => {
      onNextHeartbeatWriteFailed = resolve;
    });
    failNextDbWrite = true;
    wsWinWindow.emit('message', Buffer.from(JSON.stringify({ type: 'heartbeat', daemonVersion: '0.2.1' })));
    await hbUpgradeWriteFailed;
    await waitForCondition(
      () => winWindowBridge.getDaemonVersion() === '0.2.1' && !winWindowBridge.isControlledNodeTransitionVersionConfirmed(),
      'heartbeat upgrade write failure handling',
    );
    expect(winWindowBridge.getDaemonVersion()).toBe('0.2.1');
    expect(winWindowBridge.isControlledNodeTransitionVersionConfirmed()).toBe(false);
    expect(winDbVer).toBe('0.1.9');
    for (const method of ['GET', 'HEAD'] as const) {
      const hbUpgradeFailRes = await app.request(
        `/api/enroll/v2/node-artifact?serverId=${winId}&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.NODE}`,
        { method, headers: { authorization: `Bearer ${winToken}` } },
      );
      expect(hbUpgradeFailRes.status).toBe(503);
      expect(hbUpgradeFailRes.headers.get('retry-after')).toBe('5');
      if (method === 'GET') {
        expect(await hbUpgradeFailRes.json()).toEqual({ error: WINDOWS_TRANSITION_UNAVAILABLE_ERROR });
      }
    }
    // Retry heartbeat commits '0.2.1' & auth generation -> confirmed, GET & HEAD serve latest 0.3.0!
    wsWinWindow.emit('message', Buffer.from(JSON.stringify({ type: 'heartbeat' })));
    await waitForCondition(
      () => winDbVer === '0.2.1' && typeof winAuthGen === 'string' && winWindowBridge.isControlledNodeTransitionVersionConfirmed(),
      'heartbeat upgrade recovery commit',
    );
    expect(winDbVer).toBe('0.2.1');
    expect(typeof winAuthGen).toBe('string');
    expect(winWindowBridge.isControlledNodeTransitionVersionConfirmed()).toBe(true);
    for (const method of ['GET', 'HEAD'] as const) {
      const hbUpgradeRecoveredRes = await app.request(
        `/api/enroll/v2/node-artifact?serverId=${winId}&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.NODE}`,
        { method, headers: { authorization: `Bearer ${winToken}` } },
      );
      expect(hbUpgradeRecoveredRes.status).toBe(200);
      expect(hbUpgradeRecoveredRes.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION)).toBe('0.3.0');
      if (method === 'GET') await hbUpgradeRecoveredRes.arrayBuffer();
    }

    // (g) Concurrent interleaving: auth(A) DB write suspended while authPromise is open;
    // heartbeat(B) commits version B and publishes availability during auth without sending WS upgrade yet;
    // once auth(A) completes, WS dispatches B's exact upgrade target WITHOUT requiring a reconnect!
    winWindowBridge.dispose();
    for (const [authVer, hbVer, expectedTarget] of [
      ['0.1.9', '0.2.0', '0.3.0'],
      ['0.2.0', '0.1.9', '0.2.0'],
    ] as const) {
      winDbVer = null;
      winStatus = 'offline';
      winLastHeartbeatAt = 0;
      winAuthGen = null;
      let releaseInterleavedAuthWrite!: () => void;
      holdNextHeartbeatWrite = new Promise<void>((resolve) => {
        releaseInterleavedAuthWrite = resolve;
      });
      const authWriteHeld = new Promise<number | null>((resolve) => {
        onNextHeartbeatWriteHeld = resolve;
      });
      const interleaveBridge = WsBridge.get(winId);
      bridgesToCleanup.push(interleaveBridge);
      let resolveHbAvailability!: () => void;
      const hbAvailabilitySynced = new Promise<void>((resolve) => {
        resolveHbAvailability = resolve;
      });
      const origSyncAvailability = interleaveBridge.syncControlledNodeArtifactAvailability.bind(interleaveBridge);
      const syncAvailabilitySpy = vi
        .spyOn(interleaveBridge, 'syncControlledNodeArtifactAvailability')
        .mockImplementation((availability) => {
          origSyncAvailability(availability);
          if (
            availability.available
            && availability.targetVersion === expectedTarget
            && winDbVer === hbVer
          ) {
            resolveHbAvailability();
          }
        });
      const wsInterleave = new MockWs();
      interleaveBridge.handleDaemonConnection(wsInterleave as never, mockDb, wsEnv);
      wsInterleave.emit('message', Buffer.from(JSON.stringify({
        type: 'auth',
        serverId: winId,
        token: winToken,
        daemonVersion: authVer,
        capabilities: [CONTROLLED_NODE_SAFE_SELF_UPGRADE_CAPABILITY],
      })));
      // Deterministically wait until auth(A) enters authHeartbeatPersist (blocked on holdNextHeartbeatWrite).
      try {
        const authWriteTs = await authWriteHeld;
        expect(interleaveBridge.isDaemonConnected()).toBe(true);
        expect(interleaveBridge.isControlledNodeTransitionVersionConfirmed()).toBe(false);

        // Ensure heartbeat(B) receives a strictly newer timestamp (> auth's timestamp) without relying on a 20ms sleep.
        if (authWriteTs !== null) {
          while (Date.now() <= authWriteTs) {
            await new Promise((resolve) => setTimeout(resolve, 1));
          }
        }

        // Early heartbeat with version B commits DB during authPromise; wait until its async artifact
        // availability resolution also settles before switching to fake timers and releasing auth(A).
        wsInterleave.emit('message', Buffer.from(JSON.stringify({ type: 'heartbeat', daemonVersion: hbVer })));
        await hbAvailabilitySynced;
      } finally {
        syncAvailabilitySpy.mockRestore();
      }
      expect(winDbVer).toBe(hbVer);
      expect(interleaveBridge.isControlledNodeTransitionVersionConfirmed()).toBe(true);
      // No WS daemon.upgrade may be emitted before authPromise finishes.
      expect(wsInterleave.sentMessages().filter((m) => m.type === 'daemon.upgrade')).toHaveLength(0);

      // Now switch to fake timers, release auth(A)'s suspended DB write (which yields 0 rows because hbVer is newer),
      // await post-auth completion, advance stagger timer, and verify B's exact target is dispatched!
      vi.useFakeTimers();
      try {
        releaseInterleavedAuthWrite();
        await waitForPostAuthUpgradeArmed(interleaveBridge);
        await vi.advanceTimersByTimeAsync(controlledNodeUpgradeStaggerMs(winId) + 30);
      } finally {
        vi.useRealTimers();
      }
      expect(winDbVer).toBe(hbVer);
      expect(interleaveBridge.isControlledNodeTransitionVersionConfirmed()).toBe(true);
      const interleavedUpgrades = wsInterleave.sentMessages().filter((m) => m.type === 'daemon.upgrade');
      expect(interleavedUpgrades).toHaveLength(1);
      expect(interleavedUpgrades[0]?.targetVersion).toBe(expectedTarget);
      interleaveBridge.dispose();
    }
  });
});
