import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDaemonRuntimeFilesDocument, createDaemonRuntimeManifest } from '../../scripts/daemon-runtime-artifacts.mjs';
// @ts-expect-error plain .mjs build script
import { writeWindowsDaemonRuntimeReleaseAnchor } from '../../scripts/build-daemon-runtime.mjs';
import { openDaemonRuntimeArtifact } from '../../server/src/services/controlled-node-artifact-catalog.js';
import {
  AZURE_ARTIFACT_SIGNING_PUBLISHER_ID,
} from '../../shared/windows-artifact-publisher.js';
import {
  CONTROLLED_NODE_ARTIFACT_ASSETS,
  CONTROLLED_NODE_ARTIFACT_HEADERS,
} from '../../shared/controlled-node-artifacts.js';
import {
  daemonRuntimeManifestFilename,
  desktopReleaseTargetManifestFilename,
} from '../../shared/desktop-release-manifest.js';
import {
  DAEMON_RUNTIME_CRITICAL_ENTRY_PATHS,
  DAEMON_RUNTIME_FILES_FILENAME,
  DAEMON_RUNTIME_LOCK_DIR_NAME,
  DAEMON_RUNTIME_SWITCH_STATE_FILE,
  UPGRADE_COOLDOWN_SENTINEL_FILE,
  acquireRuntimeUpgradeLock,
  buildLinuxSystemdRunSwitchArgs,
  buildMacosTransientLaunchAgentPlist,
  buildWindowsSwitchRunnerTaskXml,
  claimHandoffRuntimeUpgradeLock,
  inspectDaemonRuntimeMode,
  launchDetachedDaemonRuntimeSwitchRunner,
  readCurrentPointerTarget,
  readHandoffDecisionRecord,
  readRuntimeUpgradeLockOwner,
  readVerifiedDaemonIdentity,
  readWindowsDaemonRuntimeReleaseAnchor,
  recoverInterruptedDaemonRuntimeSwitch,
  releaseRuntimeUpgradeLock,
  resolveLegacyNpmCliFallback,
  rollbackDaemonRuntimeCurrentPointer,
  stopVerifiedDaemon,
  switchDaemonRuntimeCurrentPointer,
  transferRuntimeUpgradeLock,
  upgradeBundledDaemonRuntime,
  verifyStagedDaemonRuntimeTree,
} from '../../src/daemon/daemon-runtime-upgrade.js';
import { runDetachedSwitchTransaction } from '../../src/daemon/daemon-runtime-switch-helper.mjs';
import {
  linuxProcStatLiveness,
  ownerMatchesLiveProcess,
  probeProcessLivenessWithExec,
  probeProcessStartToken,
  psLiveness,
} from '../../src/daemon/daemon-lock-identity.mjs';
import { acquireInstanceLock, releaseInstanceLock } from '../../src/daemon/instance-lock.js';
import {
  followDetachedDaemonRuntimeSwitch,
  runDetachedPosixUpgrade,
  runDetachedWindowsUpgrade,
} from '../../src/cli/upgrade-detached.js';
import { inspectImcodesCliResolution, installImcodesCliWrapper } from '../../src/node/imcodes-cli-wrapper.js';
import { discoverCodingDaemonRuntime } from '../../src/node/local-daemon-control.js';
import { resolvePosixDaemonServicePaths } from '../../src/util/posix-daemon-service.js';
import { buildPosixRestartCommand, buildPosixUpgradeScript } from '../../src/util/posix-upgrade-script.js';
import { launchWindowsUpgrade } from '../../src/util/windows-upgrade-script.js';
import { imcodesStateDirForHome } from '../../src/util/imcodes-state-dir.js';

type LiveTestPlatform = 'linux' | 'darwin' | 'win32';
const hostPlatform: LiveTestPlatform = process.platform === 'win32'
  ? 'win32'
  : process.platform === 'darwin'
    ? 'darwin'
    : 'linux';
const LOCK_IDENTITY_MODULE_URL = new URL('../../src/daemon/daemon-lock-identity.mjs', import.meta.url).href;

function mismatchedStartTokenForHost(): string {
  if (hostPlatform === 'linux') return 'linux:0';
  if (hostPlatform === 'win32') return 'windows:0';
  return 'ps:Thu Jan  1 00:00:00 1970';
}

const tempDirs: string[] = [];
const chmodRestore: Array<{ path: string; mode: number }> = [];

function sha256(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFakeDaemonScript(scriptPath: string, stateDir: string, version: string, includeLockMetadata = true): void {
  const statusPath = JSON.stringify(join(stateDir, 'daemon-runtime.json'));
  const lockPath = JSON.stringify(join(stateDir, 'daemon.lock.json'));
  const pidPath = JSON.stringify(join(stateDir, 'daemon.pid'));
  const socketPath = JSON.stringify(join(stateDir, 'daemon.sock'));
  const nodeScript = [
    "const fs=require('fs');",
    'const p=Number(process.argv[1]);',
    'const s=Date.now();',
    ...(includeLockMetadata
      ? [
          `(async()=>{const {probeProcessStartToken}=await import(${JSON.stringify(LOCK_IDENTITY_MODULE_URL)});`,
          'const startToken=probeProcessStartToken(p);',
          "if(!startToken)throw new Error('probeProcessStartToken_failed');",
          `fs.writeFileSync(${statusPath}, JSON.stringify({pid:p,startedAt:s,updatedAt:s,restartCount:1,version:${JSON.stringify(version)}}));`,
          `fs.writeFileSync(${lockPath}, JSON.stringify({version:1,pid:p,startToken,acquiredAt:s,socketPath:${socketPath},sessionIds:[],residualResources:[]}));`,
          '})().catch((err)=>{console.error(err);process.exit(1);});',
        ]
      : [
          `fs.writeFileSync(${statusPath}, JSON.stringify({pid:p,startedAt:s,updatedAt:s,restartCount:1,version:${JSON.stringify(version)}}));`,
        ]),
  ].join('');
  writeFileSync(
    scriptPath,
    `#!/bin/sh
sleep 15 >/dev/null 2>&1 &
PID=$!
echo "$PID" > ${pidPath}
${JSON.stringify(process.execPath)} -e ${JSON.stringify(nodeScript)} "$PID"
`,
    { mode: 0o755 },
  );
}

/**
 * Create a self-contained runnable `daemon-runtime` layout inside `destDir`.
 * Uses a real executable node binary (symlink to host node ONLY inside fixtures outside staging,
 * OR direct copy / shell shim in archives so staging contains no escaping symlinks!).
 */
function writeRunnableTree(
  destDir: string,
  version: string,
  options: {
    omitEntry?: string;
    includeFilesDoc?: boolean;
    useShellShimForNode?: boolean;
  } = {},
): { nodePath: string; entryPath: string } {
  mkdirSync(join(destDir, 'bin'), { recursive: true });
  const nodePath = join(destDir, 'bin', 'node');
  // In packaged archives, bin/node must be an executable regular file (never a symlink escaping root).
  if (options.useShellShimForNode !== false) {
    writeFileSync(
      nodePath,
      `#!/bin/sh\nexec "${process.execPath}" "$@"\n`,
      { mode: 0o755 },
    );
  } else {
    writeFileSync(nodePath, readFileSync(process.execPath), { mode: 0o755 });
  }

  for (const rel of DAEMON_RUNTIME_CRITICAL_ENTRY_PATHS) {
    if (options.omitEntry === rel) continue;
    const abs = join(destDir, ...rel.split('/'));
    mkdirSync(join(abs, '..'), { recursive: true });
    if (rel === 'package/package.json') {
      writeFileSync(
        abs,
        JSON.stringify({ name: 'imcodes', version }, null, 2),
      );
    } else if (rel === 'package/dist/src/index.js') {
      writeFileSync(
        abs,
        `if (process.argv.includes('--version')) { console.log('${version}'); process.exit(0); }\n`,
      );
    } else {
      writeFileSync(abs, `// ${rel} (${version})\n`);
    }
  }

  if (options.includeFilesDoc) {
    const entries: Array<{ path: string; size: number; sha256: string; executable: boolean }> = [];
    for (const rel of ['bin/node', ...DAEMON_RUNTIME_CRITICAL_ENTRY_PATHS]) {
      if (options.omitEntry === rel) continue;
      const abs = join(destDir, ...rel.split('/'));
      const buf = readFileSync(abs);
      entries.push({
        path: rel,
        size: buf.length,
        sha256: sha256(buf),
        executable: rel === 'bin/node',
      });
    }
    writeFileSync(
      join(destDir, DAEMON_RUNTIME_FILES_FILENAME),
      JSON.stringify({ schemaVersion: 1, files: entries }, null, 2),
    );
  }

  return {
    nodePath,
    entryPath: join(destDir, 'package', 'dist', 'src', 'index.js'),
  };
}

/**
 * Create a self-contained runnable `daemon-runtime` layout inside `destDir`,
 * optionally packaging it with the REAL `createDaemonRuntimeManifest` generator
 * (`scripts/daemon-runtime-artifacts.mjs`) and `daemon-runtime-<target>.manifest.json`.
 */
async function buildRuntimeFeedArtifact(
  destDir: string,
  version: string,
  options: {
    os?: LiveTestPlatform;
    omitEntry?: string;
    includeFilesDoc?: boolean;
    useShellShimForNode?: boolean;
    archiveOut: { dir: string; includeReleaseManifest?: boolean; targetSubdir?: boolean };
    preArchiveHook?: (bundleDir: string) => void;
  },
): Promise<{
  nodePath: string;
  entryPath: string;
  archivePath: string;
  manifestPath: string;
  archiveBytes: Buffer;
  manifestBytes: Buffer;
  releaseManifestBytes?: Buffer;
}> {
  const { nodePath, entryPath } = writeRunnableTree(destDir, version, options);
  options.preArchiveHook?.(destDir);

  const os = options.os ?? 'linux';
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const target = `${os}-${arch}` as const;
  const artifactDir = options.archiveOut.targetSubdir ? join(options.archiveOut.dir, 'daemon-runtime') : options.archiveOut.dir;
  mkdirSync(artifactDir, { recursive: true });
  const archiveName = `daemon-runtime-${target}.tar.gz`;
  const archivePath = join(artifactDir, archiveName);
  execFileSync('tar', ['-czf', archivePath, '-C', destDir, '.'], { stdio: 'pipe' });

  let manifestObj: Record<string, unknown>;
  if (options.omitEntry || options.preArchiveHook) {
    // Allow negative tests omitting critical entries to craft an otherwise-canonical manifest.
    const archiveBytes = readFileSync(archivePath);
    manifestObj = {
      schemaVersion: 1,
      artifact: {
        fileName: archiveName,
        format: 'tar.gz',
        os,
        arch,
        size: archiveBytes.length,
        sha256: sha256(archiveBytes),
      },
      entrypoint: { node: 'bin/node', script: 'package/dist/src/index.js' },
      toolchain: { nodeProvider: 'official-node', nodeVersion: process.version },
      build: { commit: 'abcdef123456', version },
      totalUncompressedBytes: 0,
      fileCount: 0,
      files: [],
    };
    const fileEntries: Array<{ path: string; size: number; sha256: string; executable?: boolean }> = [];
    for (const rel of ['bin/node', ...DAEMON_RUNTIME_CRITICAL_ENTRY_PATHS]) {
      if (options.omitEntry === rel) continue;
      const abs = join(destDir, ...rel.split('/'));
      if (!existsSync(abs) || lstatSync(abs).isSymbolicLink()) continue;
      const buf = readFileSync(abs);
      fileEntries.push({ path: rel, size: buf.length, sha256: sha256(buf), ...(rel === 'bin/node' ? { executable: true } : {}) });
    }
    if (options.omitEntry !== 'package/dist/src/cli.js' && existsSync(join(destDir, 'package/dist/src/cli.js'))) {
      // ensure cli.js included when present
    }
    manifestObj.files = fileEntries;
    manifestObj.fileCount = fileEntries.length;
    manifestObj.totalUncompressedBytes = fileEntries.reduce((s, e) => s + e.size, 0);
  } else {
    const built = await createDaemonRuntimeManifest({
      bundleRoot: destDir,
      archivePath,
      os,
      arch,
      nodeVersion: 'v22.11.0',
      nodeProvider: 'official-node',
      nodeArchive: `node-v22.11.0-${os}-${arch}.tar.gz`,
      nodeArchiveSha256: 'a'.repeat(64),
      buildCommit: 'abcdef123456',
      buildVersion: version,
    });
    manifestObj = built.manifest;
  }

  const manifestBytes = Buffer.from(JSON.stringify(manifestObj, null, 2), 'utf8');
  const manifestPath = join(artifactDir, daemonRuntimeManifestFilename(target));
  writeFileSync(manifestPath, manifestBytes);
  const archiveBytes = readFileSync(archivePath);
  const archiveSha = sha256(archiveBytes);

  let releaseManifestBytes: Buffer | undefined;
  if (options.archiveOut.includeReleaseManifest) {
    const rmObj = {
      schemaVersion: 1,
      releaseVersion: version,
      gitSha: 'abcdef123456',
      generatedAt: new Date().toISOString(),
      targets: {
        [target]: {
          target,
          os,
          arch,
          components: {
            'imcodes-node': {
              component: 'imcodes-node',
              version,
              fileName: `imcodes-node-${os}${target.endsWith('arm64') ? '-arm64' : ''}`,
              sha256: '1'.repeat(64),
              sizeBytes: 123,
              compat: { os, arch },
            },
            'remote-desktop': {
              component: 'remote-desktop',
              version,
              fileName: `imcodes-${os}-remote-desktop-worker`,
              sha256: '2'.repeat(64),
              sizeBytes: 456,
              compat: { os, arch, protocolVersion: 2 },
            },
            'open-computer-use': {
              component: 'open-computer-use',
              version,
              fileName: 'open-computer-use',
              sha256: '3'.repeat(64),
              sizeBytes: 789,
              compat: { os, arch },
            },
            'daemon-runtime': {
              component: 'daemon-runtime',
              version,
              fileName: archiveName,
              sha256: archiveSha,
              sizeBytes: archiveBytes.length,
              compat: { os, arch, nodeVersion: process.version },
            },
          },
        },
      },
    };
    releaseManifestBytes = Buffer.from(JSON.stringify(rmObj, null, 2), 'utf8');
    writeFileSync(join(options.archiveOut.dir, desktopReleaseTargetManifestFilename(target)), releaseManifestBytes);
  }

  return { nodePath, entryPath, archivePath, manifestPath, archiveBytes, manifestBytes, releaseManifestBytes };
}

afterEach(() => {
  while (chmodRestore.length > 0) {
    const item = chmodRestore.pop()!;
    try {
      chmodSync(item.path, item.mode);
    } catch {
      // best effort
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('daemon-runtime atomic self-upgrade, rollback, discovery priority & fallback', () => {
  it('refuses auto-upgrade cleanly on git checkout / dev symlink (dev_symlink_exempt)', async () => {
    const devRepo = makeTempDir('imcodes-dev-repo-');
    mkdirSync(join(devRepo, '.git'), { recursive: true });
    mkdirSync(join(devRepo, 'dist', 'src'), { recursive: true });
    const realEntry = join(devRepo, 'dist', 'src', 'index.js');
    writeFileSync(realEntry, 'console.log("dev");\n');

    const linkDir = makeTempDir('imcodes-dev-bin-');
    const symEntry = join(linkDir, 'imcodes');
    symlinkSync(realEntry, symEntry);

    expect(inspectDaemonRuntimeMode({ entryScriptPath: symEntry })).toMatchObject({
      mode: 'dev_exempt',
      reason: 'dev_symlink_exempt',
    });

    const result = await upgradeBundledDaemonRuntime({
      platform: 'linux',
      arch: process.arch,
      currentVersion: '0.1.2',
      entryScriptPath: symEntry,
    });
    expect(result).toMatchObject({
      status: 'blocked',
      reason: 'dev_symlink_exempt',
    });

    // Package running from node_modules is treated as legacy_cli (not dev_exempt)
    const nmEntry = join(devRepo, 'node_modules', 'imcodes', 'dist', 'src', 'index.js');
    mkdirSync(join(nmEntry, '..'), { recursive: true });
    writeFileSync(nmEntry, 'console.log("npm");\n');
    expect(inspectDaemonRuntimeMode({ entryScriptPath: nmEntry })).toMatchObject({
      mode: 'legacy_cli',
    });
  });

  it('upgrades daemon-runtime atomically via server artifact endpoint, verifies release manifest, and prunes older releases keeping current + previous', async () => {
    const root = makeTempDir('imcodes-rt-srv-');
    const runtimeRoot = join(root, 'daemon-runtime');
    const rel100 = join(runtimeRoot, 'releases', '1.0.0');
    const rel110 = join(runtimeRoot, 'releases', '1.1.0');
    writeRunnableTree(rel100, '1.0.0');
    const curLayout = writeRunnableTree(rel110, '1.1.0');
    switchDaemonRuntimeCurrentPointer(runtimeRoot, rel110, 'linux');

    const buildRoot = makeTempDir('imcodes-rt-build-120-');
    const stagedOut = makeTempDir('imcodes-rt-dist-120-');
    const built = await buildRuntimeFeedArtifact(buildRoot, '1.2.0', {
      includeFilesDoc: true,
      archiveOut: { dir: stagedOut, includeReleaseManifest: true },
    });
    const rmSha = sha256(built.releaseManifestBytes!);

    const fetchImpl = async (url: string) => {
      if (url.includes(`asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.DAEMON_RUNTIME_MANIFEST}`)) {
        return new Response(built.manifestBytes, {
          status: 200,
          headers: { [CONTROLLED_NODE_ARTIFACT_HEADERS.SHA256]: sha256(built.manifestBytes!) },
        });
      }
      if (url.includes(`asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.DAEMON_RUNTIME}`)) {
        return new Response(built.archiveBytes, {
          status: 200,
          headers: {
            [CONTROLLED_NODE_ARTIFACT_HEADERS.SHA256]: sha256(built.archiveBytes!),
            [CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION]: '1.2.0',
            [CONTROLLED_NODE_ARTIFACT_HEADERS.RELEASE_MANIFEST_SHA256]: rmSha,
          },
        });
      }
      if (url.includes(`asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.DESKTOP_RELEASE_MANIFEST}`)) {
        return new Response(built.releaseManifestBytes, {
          status: 200,
          headers: { [CONTROLLED_NODE_ARTIFACT_HEADERS.SHA256]: rmSha },
        });
      }
      return new Response('not found', { status: 404 });
    };

    const restarts: string[] = [];
    const res = await upgradeBundledDaemonRuntime({
      platform: 'linux',
      arch: process.arch,
      currentVersion: '1.1.0',
      targetVersion: '1.2.0',
      execPath: curLayout.nodePath,
      entryScriptPath: curLayout.entryPath,
      runtimeRootOverride: runtimeRoot,
      source: {
        kind: 'server',
        serverUrl: 'https://im.example',
        serverId: 'srv-1',
        token: 'tok-1',
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
      restartService: async (ctx) => {
        restarts.push(`${ctx.previousVersion}->${ctx.targetVersion}`);
      },
    });

    expect(res).toMatchObject({
      status: 'upgraded',
      targetVersion: '1.2.0',
      previousVersion: '1.1.0',
      writableRootKind: 'in_place',
      rolledBack: false,
    });
    expect(readlinkSync(join(runtimeRoot, 'current'))).toBe(resolve(join(runtimeRoot, 'releases', '1.2.0')));
    expect(existsSync(join(runtimeRoot, 'releases', '1.2.0'))).toBe(true);
    expect(existsSync(join(runtimeRoot, 'releases', '1.1.0'))).toBe(true);
    expect(existsSync(join(runtimeRoot, 'releases', '1.0.0'))).toBe(false);
    expect(restarts).toEqual(['1.1.0->1.2.0']);
  });

  it('handles HTTPS 302 external redirects on daemon-runtime server downloads while stripping auth headers and enforcing origin SHA256', async () => {
    const root = makeTempDir('imcodes-rt-redir-');
    const runtimeRoot = join(root, 'daemon-runtime');
    const rel110 = join(runtimeRoot, 'releases', '1.1.0');
    const curLayout = writeRunnableTree(rel110, '1.1.0');
    switchDaemonRuntimeCurrentPointer(runtimeRoot, rel110, 'linux');

    const buildRoot = makeTempDir('imcodes-rt-redir-build-');
    const stagedOut = makeTempDir('imcodes-rt-redir-dist-');
    const built = await buildRuntimeFeedArtifact(buildRoot, '1.2.0', {
      includeFilesDoc: true,
      archiveOut: { dir: stagedOut, includeReleaseManifest: true },
    });
    const rmSha = sha256(built.releaseManifestBytes!);
    const cdnSeenAuth: Array<string | null> = [];
    const originSeenOptIn: Array<string | null> = [];

    const redirectFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      if (url.startsWith('https://im.example')) {
        originSeenOptIn.push(headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.EXTERNAL_REDIRECT));
        if (url.includes(`asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.DAEMON_RUNTIME_MANIFEST}`)) {
          return new Response(null, {
            status: 302,
            headers: {
              location: 'https://cdn.imcodes.test/daemon-runtime.manifest.json',
              [CONTROLLED_NODE_ARTIFACT_HEADERS.SHA256]: sha256(built.manifestBytes!),
            },
          });
        }
        if (url.includes(`asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.DAEMON_RUNTIME}`)) {
          return new Response(null, {
            status: 302,
            headers: {
              location: 'https://objects.githubusercontent.com/imcodes/daemon-runtime.tar.gz',
              [CONTROLLED_NODE_ARTIFACT_HEADERS.SHA256]: sha256(built.archiveBytes!),
              [CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION]: '1.2.0',
              [CONTROLLED_NODE_ARTIFACT_HEADERS.RELEASE_MANIFEST_SHA256]: rmSha,
            },
          });
        }
        if (url.includes(`asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.DESKTOP_RELEASE_MANIFEST}`)) {
          return new Response(null, {
            status: 302,
            headers: {
              location: 'https://cdn.imcodes.test/desktop-release.manifest.json',
              [CONTROLLED_NODE_ARTIFACT_HEADERS.SHA256]: rmSha,
            },
          });
        }
      }
      cdnSeenAuth.push(headers.get('authorization'));
      if (url === 'https://cdn.imcodes.test/daemon-runtime.manifest.json') {
        return new Response(built.manifestBytes, { status: 200 });
      }
      if (url === 'https://objects.githubusercontent.com/imcodes/daemon-runtime.tar.gz') {
        return new Response(built.archiveBytes, { status: 200 });
      }
      if (url === 'https://cdn.imcodes.test/desktop-release.manifest.json') {
        return new Response(built.releaseManifestBytes, { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const res = await upgradeBundledDaemonRuntime({
      platform: 'linux',
      arch: process.arch,
      currentVersion: '1.1.0',
      targetVersion: '1.2.0',
      execPath: curLayout.nodePath,
      entryScriptPath: curLayout.entryPath,
      runtimeRootOverride: runtimeRoot,
      source: {
        kind: 'server',
        serverUrl: 'https://im.example',
        serverId: 'srv-1',
        token: 'tok-secret',
        fetchImpl: redirectFetch as unknown as typeof fetch,
      },
      restartService: async () => {},
    });

    expect(res).toMatchObject({ status: 'upgraded', targetVersion: '1.2.0' });
    expect(originSeenOptIn).toEqual(['1', '1', '1']);
    expect(cdnSeenAuth).toEqual([null, null, null]);

    // Rejects SHA256 mismatch when CDN returns tampered bytes after 302 redirect.
    const tamperedFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://objects.githubusercontent.com/imcodes/daemon-runtime.tar.gz') {
        return new Response('tampered-archive', { status: 200 });
      }
      return redirectFetch(input, init);
    };
    const root2 = makeTempDir('imcodes-rt-redir-bad-');
    const rtRoot2 = join(root2, 'daemon-runtime');
    const rel110b = join(rtRoot2, 'releases', '1.1.0');
    const lay2 = writeRunnableTree(rel110b, '1.1.0');
    switchDaemonRuntimeCurrentPointer(rtRoot2, rel110b, 'linux');
    await expect(upgradeBundledDaemonRuntime({
      platform: 'linux',
      arch: process.arch,
      currentVersion: '1.1.0',
      targetVersion: '1.2.0',
      execPath: lay2.nodePath,
      entryScriptPath: lay2.entryPath,
      runtimeRootOverride: rtRoot2,
      source: {
        kind: 'server',
        serverUrl: 'https://im.example',
        serverId: 'srv-1',
        token: 'tok-secret',
        fetchImpl: tamperedFetch as unknown as typeof fetch,
      },
      restartService: async () => {},
    })).rejects.toThrow('daemon_runtime_archive_header_sha256_mismatch');

    // Falls back ONCE to direct origin stream (omitting x-imcodes-external-artifact-redirect) when R2/CDN returns drifted bytes or 404.
    const fallbackRoot = makeTempDir('imcodes-rt-redir-fallback-');
    const fallbackRtRoot = join(fallbackRoot, 'daemon-runtime');
    const rel110c = join(fallbackRtRoot, 'releases', '1.1.0');
    const lay3 = writeRunnableTree(rel110c, '1.1.0');
    switchDaemonRuntimeCurrentPointer(fallbackRtRoot, rel110c, 'linux');
    const fallbackArchiveRequests: Array<{ url: string; optIn: string | null }> = [];
    const driftedR2FallbackFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      if (url.startsWith('https://im.example')) {
        const optIn = headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.EXTERNAL_REDIRECT);
        if (url.includes(`asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.DAEMON_RUNTIME}`)
          && !url.includes(`asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.DAEMON_RUNTIME_MANIFEST}`)) {
          fallbackArchiveRequests.push({ url, optIn });
          if (optIn === '1') {
            return new Response(null, {
              status: 302,
              headers: {
                location: 'https://dl.im.codes/dev/daemon-runtime-linux.tar.gz',
                [CONTROLLED_NODE_ARTIFACT_HEADERS.SHA256]: sha256(built.archiveBytes!),
                [CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION]: '1.2.0',
                [CONTROLLED_NODE_ARTIFACT_HEADERS.RELEASE_MANIFEST_SHA256]: rmSha,
              },
            });
          }
          return new Response(built.archiveBytes, {
            status: 200,
            headers: {
              [CONTROLLED_NODE_ARTIFACT_HEADERS.SHA256]: sha256(built.archiveBytes!),
              [CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION]: '1.2.0',
              [CONTROLLED_NODE_ARTIFACT_HEADERS.RELEASE_MANIFEST_SHA256]: rmSha,
            },
          });
        }
        return redirectFetch(input, init);
      }
      if (url === 'https://dl.im.codes/dev/daemon-runtime-linux.tar.gz') {
        return new Response('drifted-newer-archive-bytes', { status: 200 });
      }
      return redirectFetch(input, init);
    };

    const recovered = await upgradeBundledDaemonRuntime({
      platform: 'linux',
      arch: process.arch,
      currentVersion: '1.1.0',
      targetVersion: '1.2.0',
      execPath: lay3.nodePath,
      entryScriptPath: lay3.entryPath,
      runtimeRootOverride: fallbackRtRoot,
      source: {
        kind: 'server',
        serverUrl: 'https://im.example',
        serverId: 'srv-1',
        token: 'tok-secret',
        fetchImpl: driftedR2FallbackFetch as unknown as typeof fetch,
      },
      restartService: async () => {},
    });
    expect(recovered).toMatchObject({ status: 'upgraded', targetVersion: '1.2.0' });
    expect(fallbackArchiveRequests).toHaveLength(2);
    expect(fallbackArchiveRequests[0]?.optIn).toBe('1');
    expect(fallbackArchiveRequests[1]?.optIn).toBeNull();
  });

  it('automatically rolls back current pointer and restarts old version when post-restart health check fails', async () => {
    const root = makeTempDir('imcodes-rt-rb-');
    const runtimeRoot = join(root, 'daemon-runtime');
    const rel110 = join(runtimeRoot, 'releases', '1.1.0');
    const curLayout = writeRunnableTree(rel110, '1.1.0');
    switchDaemonRuntimeCurrentPointer(runtimeRoot, rel110, 'linux');

    const buildRoot = makeTempDir('imcodes-rt-build-bad-');
    const localFeed = makeTempDir('imcodes-rt-feed-bad-');
    await buildRuntimeFeedArtifact(buildRoot, '1.2.0', {
      includeFilesDoc: true,
      archiveOut: { dir: localFeed, includeReleaseManifest: true },
    });

    const restartCalls: string[] = [];
    const seenPhases: string[] = [];

    const res = await upgradeBundledDaemonRuntime({
      platform: 'linux',
      arch: process.arch,
      currentVersion: '1.1.0',
      execPath: curLayout.nodePath,
      entryScriptPath: curLayout.entryPath,
      runtimeRootOverride: runtimeRoot,
      source: { kind: 'local', dir: localFeed },
      restartService: async (ctx) => {
        restartCalls.push(`${ctx.previousVersion}->${ctx.targetVersion}`);
      },
      healthCheck: async (ctx) => {
        seenPhases.push(ctx.phase);
        if (ctx.phase === 'post_restart') {
          throw new Error('simulated_post_restart_crash');
        }
      },
    });

    expect(res).toMatchObject({
      status: 'rolled_back',
      targetVersion: '1.2.0',
      previousVersion: '1.1.0',
      restoredTarget: resolve(rel110),
      rolledBack: true,
    });
    expect(seenPhases).toEqual(['pre_switch', 'post_restart']);
    expect(restartCalls).toEqual(['1.1.0->1.2.0', '1.2.0->1.1.0']);
    expect(readlinkSync(join(runtimeRoot, 'current'))).toBe(resolve(rel110));
  });

  it('aborts pre-switch before touching current when archive fails pre-switch health probe or contains symlink escape or missing entrypoint', async () => {
    const root = makeTempDir('imcodes-rt-sec-');
    const runtimeRoot = join(root, 'daemon-runtime');
    const rel110 = join(runtimeRoot, 'releases', '1.1.0');
    const curLayout = writeRunnableTree(rel110, '1.1.0');
    switchDaemonRuntimeCurrentPointer(runtimeRoot, rel110, 'linux');

    // Case 1: Pre-switch probe fails -> current stays 1.1.0
    const build1 = makeTempDir('imcodes-rt-pre-');
    const feed1 = makeTempDir('imcodes-rt-feed-pre-');
    await buildRuntimeFeedArtifact(build1, '1.2.0', { archiveOut: { dir: feed1 } });
    await expect(upgradeBundledDaemonRuntime({
      platform: 'linux',
      arch: process.arch,
      currentVersion: '1.1.0',
      execPath: curLayout.nodePath,
      entryScriptPath: curLayout.entryPath,
      runtimeRootOverride: runtimeRoot,
      source: { kind: 'local', dir: feed1 },
      healthCheck: async () => {
        throw new Error('pre_switch_probe_failed');
      },
    })).rejects.toThrow('pre_switch_probe_failed');
    expect(readlinkSync(join(runtimeRoot, 'current'))).toBe(resolve(rel110));

    // Case 2: Missing critical bootstrap inside archive (omitted before creating manifest, keeping 4 shared critical entries intact)
    const build2 = makeTempDir('imcodes-rt-missing-');
    const feed2 = makeTempDir('imcodes-rt-feed-missing-');
    await buildRuntimeFeedArtifact(build2, '1.3.0', {
      omitEntry: 'package/dist/src/daemon/memory-mcp-bootstrap.js',
      archiveOut: { dir: feed2 },
    });
    await expect(upgradeBundledDaemonRuntime({
      platform: 'linux',
      arch: process.arch,
      currentVersion: '1.1.0',
      execPath: curLayout.nodePath,
      entryScriptPath: curLayout.entryPath,
      runtimeRootOverride: runtimeRoot,
      source: { kind: 'local', dir: feed2 },
    })).rejects.toThrow(/daemon_runtime_missing_critical_entry/);
    expect(readlinkSync(join(runtimeRoot, 'current'))).toBe(resolve(rel110));

    // Case 3: Escaping symlink inside archive
    const build3 = makeTempDir('imcodes-rt-sym-');
    const feed3 = makeTempDir('imcodes-rt-feed-sym-');
    const secret = join(root, 'outside-secret.txt');
    writeFileSync(secret, 'secret');
    const built3 = await buildRuntimeFeedArtifact(build3, '1.4.0', {
      archiveOut: { dir: feed3 },
      preArchiveHook: (bundleDir) => {
        symlinkSync(secret, join(bundleDir, 'package', 'escape-link'));
      },
    });
    await expect(upgradeBundledDaemonRuntime({
      platform: 'linux',
      arch: process.arch,
      currentVersion: '1.1.0',
      execPath: built3.nodePath,
      entryScriptPath: built3.entryPath,
      runtimeRootOverride: runtimeRoot,
      source: { kind: 'local', dir: feed3 },
    })).rejects.toThrow(/daemon_runtime_symlink_escape/);
    expect(readlinkSync(join(runtimeRoot, 'current'))).toBe(resolve(rel110));
  });

  it('uses user-level daemon-runtime fallback when system root is read-only and prioritizes highest valid version in discovery/CLI', async () => {
    const root = makeTempDir('imcodes-rt-ro-');
    const sysRuntimeRoot = join(root, 'sys', 'daemon-runtime');
    const rel110 = join(sysRuntimeRoot, 'releases', '1.1.0');
    const sysLayout = writeRunnableTree(rel110, '1.1.0');
    switchDaemonRuntimeCurrentPointer(sysRuntimeRoot, rel110, 'linux');

    // Make system runtimeRoot read-only (non-root user cannot write into it)
    chmodSync(sysRuntimeRoot, 0o555);
    chmodRestore.push({ path: sysRuntimeRoot, mode: 0o755 });

    const userHome = join(root, 'home');
    mkdirSync(userHome, { recursive: true });
    const userStateDir = join(userHome, '.imcodes');
    const buildRoot = makeTempDir('imcodes-rt-build-user-');
    const feed = makeTempDir('imcodes-rt-feed-user-');
    await buildRuntimeFeedArtifact(buildRoot, '1.2.0', { archiveOut: { dir: feed } });

    const res = await upgradeBundledDaemonRuntime({
      platform: 'linux',
      arch: process.arch,
      currentVersion: '1.1.0',
      execPath: sysLayout.nodePath,
      entryScriptPath: sysLayout.entryPath,
      runtimeRootOverride: sysRuntimeRoot,
      userHome,
      env: { IMCODES_HOME: userStateDir },
      source: { kind: 'local', dir: feed },
    });

    const userRuntimeRoot = join(userStateDir, 'daemon-runtime');
    expect(res).toMatchObject({
      status: 'upgraded',
      targetVersion: '1.2.0',
      runtimeRoot: userRuntimeRoot,
      writableRootKind: 'user_fallback',
      rolledBack: false,
    });

    // Both discoverCodingDaemonRuntime and inspectImcodesCliResolution select higher version 1.2.0!
    const discovered = discoverCodingDaemonRuntime({
      platform: 'linux',
      env: { IMCODES_HOME: userStateDir },
      userHome,
      execPath: sysLayout.nodePath,
      bundleDirs: [userRuntimeRoot, sysRuntimeRoot],
      cliCandidates: [],
    });
    expect(discovered?.version).toBe('1.2.0');
    expect(discovered?.bundleDir).toBe(join(userRuntimeRoot, 'current'));

    const resolvedCli = inspectImcodesCliResolution({
      platform: 'linux',
      runtimeRoot: sysRuntimeRoot,
      userRuntimeRoot,
    });
    expect(resolvedCli?.source).toBe('daemon_runtime_current');
    expect(resolvedCli?.executable).toBe(join(userRuntimeRoot, 'current', 'bin', 'node'));

    // Conversely, when system has higher 1.3.0, system wins!
    chmodSync(sysRuntimeRoot, 0o755);
    const rel130 = join(sysRuntimeRoot, 'releases', '1.3.0');
    writeRunnableTree(rel130, '1.3.0');
    switchDaemonRuntimeCurrentPointer(sysRuntimeRoot, rel130, 'linux');

    const discoveredNewSys = discoverCodingDaemonRuntime({
      platform: 'linux',
      env: { IMCODES_HOME: userStateDir },
      userHome,
      execPath: sysLayout.nodePath,
      bundleDirs: [userRuntimeRoot, sysRuntimeRoot],
      cliCandidates: [],
    });
    expect(discoveredNewSys?.version).toBe('1.3.0');
    expect(discoveredNewSys?.bundleDir).toBe(join(sysRuntimeRoot, 'current'));

    const resolvedNewSys = inspectImcodesCliResolution({
      platform: 'linux',
      runtimeRoot: sysRuntimeRoot,
      userRuntimeRoot,
    });
    expect(resolvedNewSys?.executable).toBe(join(sysRuntimeRoot, 'current', 'bin', 'node'));
  });

  it('refuses downgrades cleanly and falls back to legacy CLI path when feed is unpublished (404)', async () => {
    const root = makeTempDir('imcodes-rt-fb-');
    const runtimeRoot = join(root, 'daemon-runtime');
    const rel200 = join(runtimeRoot, 'releases', '2.0.0');
    const layout = writeRunnableTree(rel200, '2.0.0');
    switchDaemonRuntimeCurrentPointer(runtimeRoot, rel200, 'linux');

    const build190 = makeTempDir('imcodes-rt-190-');
    const feed190 = makeTempDir('imcodes-rt-feed-190-');
    await buildRuntimeFeedArtifact(build190, '1.9.0', { archiveOut: { dir: feed190 } });

    const downgradeRes = await upgradeBundledDaemonRuntime({
      platform: 'linux',
      arch: process.arch,
      currentVersion: '2.0.0',
      execPath: layout.nodePath,
      entryScriptPath: layout.entryPath,
      runtimeRootOverride: runtimeRoot,
      source: { kind: 'local', dir: feed190 },
    });
    expect(downgradeRes).toMatchObject({ status: 'blocked', reason: 'downgrade_refused' });

    const fallbackRes = await upgradeBundledDaemonRuntime({
      platform: 'linux',
      arch: process.arch,
      currentVersion: '2.0.0',
      execPath: layout.nodePath,
      entryScriptPath: layout.entryPath,
      runtimeRootOverride: runtimeRoot,
      allowLegacyCliFallback: true,
      source: {
        kind: 'server',
        serverUrl: 'https://im.example',
        serverId: 'srv-1',
        token: 'tok-1',
        fetchImpl: (async () => new Response('not published', { status: 404 })) as unknown as typeof fetch,
      },
    });
    expect(fallbackRes).toMatchObject({
      status: 'fallback_legacy_cli',
      reason: 'daemon_runtime_not_published:404',
    });
  });

  it('detached switch-runner verifies daemon-runtime.json + cooldown, rejects sleep/wrong-version fakes, and rolls back automatically on failed restart', async () => {
    const root = makeTempDir('imcodes-rt-detached-');
    const stateDir = join(root, 'state');
    const runtimeRoot = join(root, 'daemon-runtime');
    const rel100 = join(runtimeRoot, 'releases', '1.0.0');
    const rel110 = join(runtimeRoot, 'releases', '1.1.0');
    const rel120 = join(runtimeRoot, 'releases', '1.2.0');
    writeRunnableTree(rel100, '1.0.0');
    writeRunnableTree(rel110, '1.1.0');
    writeRunnableTree(rel120, '1.2.0');
    mkdirSync(join(runtimeRoot, 'releases', '.staging-leftover'), { recursive: true });
    switchDaemonRuntimeCurrentPointer(runtimeRoot, rel110, hostPlatform);

    // Counterexample 1: sleep 15 without daemon-runtime.json MUST FAIL post-restart health & roll back!
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'daemon.pid'), '999999\n');
    const fakeSleepScript = join(root, 'fake-sleep-restart.sh');
    writeFileSync(
      fakeSleepScript,
      `#!/bin/sh\nsleep 15 >/dev/null 2>&1 &\necho $! > "${join(stateDir, 'daemon.pid')}"\n`,
      { mode: 0o755 },
    );
    const scriptDirSleep = mkdtempSync(join(root, 'script-sleep-'));
    const launchedSleep = await launchDetachedDaemonRuntimeSwitchRunner({
      scriptDir: scriptDirSleep,
      platform: hostPlatform,
      runtimeRoot,
      stagedReleaseDir: rel120,
      previousTarget: rel110,
      targetVersion: '1.2.0',
      stateDir,
      homeDir: root,
      keepTargets: [rel120, rel110],
      restartCommand: `"${fakeSleepScript}"`,
      healthCheckTimeoutMs: 1200,
      settleMs: 100,
      spawnRunner: () => {},
    });
    let sleepStatus = 0;
    try {
      execFileSync(process.execPath, [launchedSleep.scriptPath, join(scriptDirSleep, 'runtime-upgrade.json')], {
        stdio: 'pipe',
        timeout: 15_000,
      });
    } catch (err) {
      sleepStatus = (err as { status?: number }).status ?? 1;
    }
    try { process.kill(Number(readFileSync(join(stateDir, 'daemon.pid'), 'utf8').trim()), 'SIGKILL'); } catch {}
    expect(sleepStatus).toBe(1);
    expect(realpathSync(join(runtimeRoot, 'current'))).toBe(realpathSync(rel110));

    // Counterexample 2: daemon starts on OLD version 1.1.0 (with valid daemon.lock.json) when 1.2.0 was expected -> MUST FAIL & roll back!
    const oldVerScript = join(root, 'old-ver-restart.sh');
    writeFakeDaemonScript(oldVerScript, stateDir, '1.1.0', true);
    const scriptDirOldVer = mkdtempSync(join(root, 'script-oldver-'));
    const launchedOldVer = await launchDetachedDaemonRuntimeSwitchRunner({
      scriptDir: scriptDirOldVer,
      platform: hostPlatform,
      runtimeRoot,
      stagedReleaseDir: rel120,
      previousTarget: rel110,
      targetVersion: '1.2.0',
      stateDir,
      homeDir: root,
      keepTargets: [rel120, rel110],
      restartCommand: `"${oldVerScript}"`,
      healthCheckTimeoutMs: 1200,
      settleMs: 100,
      spawnRunner: () => {},
    });
    let oldVerStatus = 0;
    try {
      execFileSync(process.execPath, [launchedOldVer.scriptPath, join(scriptDirOldVer, 'runtime-upgrade.json')], {
        stdio: 'pipe',
        timeout: 15_000,
      });
    } catch (err) {
      oldVerStatus = (err as { status?: number }).status ?? 1;
    }
    try { process.kill(Number(readFileSync(join(stateDir, 'daemon.pid'), 'utf8').trim()), 'SIGKILL'); } catch {}
    expect(oldVerStatus).toBe(1);
    expect(realpathSync(join(runtimeRoot, 'current'))).toBe(realpathSync(rel110));

    // Happy detached path: restart spawns a live daemon writing daemon.pid + daemon.lock.json + daemon-runtime.json with target version 1.2.0
    const happyRestartScript = join(root, 'happy-restart.sh');
    writeFakeDaemonScript(happyRestartScript, stateDir, '1.2.0', true);

    const scriptDirOk = mkdtempSync(join(root, 'script-ok-'));
    const launchedOk = await launchDetachedDaemonRuntimeSwitchRunner({
      scriptDir: scriptDirOk,
      platform: hostPlatform,
      runtimeRoot,
      stagedReleaseDir: rel120,
      previousTarget: rel110,
      targetVersion: '1.2.0',
      stateDir,
      homeDir: root,
      keepTargets: [rel120, rel110],
      restartCommand: `"${happyRestartScript}"`,
      settleMs: 150,
      spawnRunner: () => {},
    });

    execFileSync(process.execPath, [launchedOk.scriptPath, join(scriptDirOk, 'runtime-upgrade.json')], {
      stdio: 'pipe',
      timeout: 15_000,
    });
    const newPid = Number(readFileSync(join(stateDir, 'daemon.pid'), 'utf8').trim());
    try { process.kill(newPid, 'SIGKILL'); } catch { /* cleanup */ }
    expect(realpathSync(join(runtimeRoot, 'current'))).toBe(realpathSync(rel120));
    expect(existsSync(join(runtimeRoot, 'releases', '1.1.0'))).toBe(true);
    expect(existsSync(join(runtimeRoot, 'releases', '1.0.0'))).toBe(false);
    expect(existsSync(join(runtimeRoot, 'releases', '.staging-leftover'))).toBe(false);
    expect(existsSync(join(stateDir, UPGRADE_COOLDOWN_SENTINEL_FILE))).toBe(true);

    // Failed restart path: restart exits 1 -> switch-runner automatically rolls current back to 1.1.0!
    switchDaemonRuntimeCurrentPointer(runtimeRoot, rel110, hostPlatform);
    const failRestartScript = join(root, 'fail-restart.sh');
    const markerFile = join(root, 'rollback-restarted.txt');
    writeFileSync(
      failRestartScript,
      `#!/bin/sh\ntarget="$(readlink "${join(runtimeRoot, 'current')}")"\necho "$target" >> "${markerFile}"\nexit 1\n`,
      { mode: 0o755 },
    );
    const scriptDirFail = mkdtempSync(join(root, 'script-fail-'));
    const launchedFail = await launchDetachedDaemonRuntimeSwitchRunner({
      scriptDir: scriptDirFail,
      platform: hostPlatform,
      runtimeRoot,
      stagedReleaseDir: rel120,
      previousTarget: rel110,
      targetVersion: '1.2.0',
      stateDir,
      homeDir: root,
      keepTargets: [rel120, rel110],
      restartCommand: `"${failRestartScript}"`,
      spawnRunner: () => {},
    });

    let exitStatus = 0;
    try {
      execFileSync(process.execPath, [launchedFail.scriptPath, join(scriptDirFail, 'runtime-upgrade.json')], {
        stdio: 'pipe',
        timeout: 15_000,
      });
    } catch (err) {
      exitStatus = (err as { status?: number }).status ?? 1;
    }
    expect(exitStatus).toBe(1);
    expect(realpathSync(join(runtimeRoot, 'current'))).toBe(realpathSync(rel110));
    const restartedTargets = readFileSync(markerFile, 'utf8').trim().split('\n');
    expect(restartedTargets).toHaveLength(2);
    expect(restartedTargets[0]).toBe(resolve(rel120));
    expect(restartedTargets[1]).toBe(resolve(rel110));
  });

  it('unlinks newly created user-fallback current pointer on rollback so read-only system runtime immediately resumes priority', async () => {
    const root = makeTempDir('imcodes-rt-ro-rb-');
    const sysRuntimeRoot = join(root, 'sys', 'daemon-runtime');
    const rel110 = join(sysRuntimeRoot, 'releases', '1.1.0');
    const sysLayout = writeRunnableTree(rel110, '1.1.0');
    switchDaemonRuntimeCurrentPointer(sysRuntimeRoot, rel110, 'linux');

    chmodSync(sysRuntimeRoot, 0o555);
    chmodRestore.push({ path: sysRuntimeRoot, mode: 0o755 });

    const userHome = join(root, 'home');
    mkdirSync(userHome, { recursive: true });
    const userStateDir = join(userHome, '.imcodes');
    const buildRoot = makeTempDir('imcodes-rt-build-120-rb-');
    const feed = makeTempDir('imcodes-rt-feed-120-rb-');
    await buildRuntimeFeedArtifact(buildRoot, '1.2.0', { archiveOut: { dir: feed } });

    const res = await upgradeBundledDaemonRuntime({
      platform: 'linux',
      arch: process.arch,
      currentVersion: '1.1.0',
      execPath: sysLayout.nodePath,
      entryScriptPath: sysLayout.entryPath,
      runtimeRootOverride: sysRuntimeRoot,
      userHome,
      env: { IMCODES_HOME: userStateDir },
      source: { kind: 'local', dir: feed },
      healthCheck: async (ctx) => {
        if (ctx.phase === 'post_restart') throw new Error('post_restart_boom');
      },
    });

    const userRuntimeRoot = join(userStateDir, 'daemon-runtime');
    expect(res).toMatchObject({ status: 'rolled_back', rolledBack: true, runtimeRoot: userRuntimeRoot });
    expect(existsSync(join(userRuntimeRoot, 'current'))).toBe(false);

    const discovered = discoverCodingDaemonRuntime({
      platform: 'linux',
      env: { IMCODES_HOME: userStateDir },
      userHome,
      execPath: sysLayout.nodePath,
      bundleDirs: [userRuntimeRoot, sysRuntimeRoot],
      cliCandidates: [],
    });
    expect(discovered?.version).toBe('1.1.0');
    expect(discovered?.bundleDir).toBe(join(sysRuntimeRoot, 'current'));
  });

  it('POSIX imcodes CLI wrapper picks strictly higher version between user ~/.imcodes/daemon-runtime and system runtime', () => {
    const root = makeTempDir('imcodes-cli-prio-');
    const sysRoot = join(root, 'sys', 'daemon-runtime');
    const userStateDir = join(root, 'user-state');
    const userRoot = join(userStateDir, 'daemon-runtime');
    const binDir = join(root, 'bin');
    mkdirSync(binDir, { recursive: true });

    const sys110 = join(sysRoot, 'releases', '1.1.0');
    const user120 = join(userRoot, 'releases', '1.2.0');
    writeRunnableTree(sys110, '1.1.0');
    writeRunnableTree(user120, '1.2.0');
    switchDaemonRuntimeCurrentPointer(sysRoot, sys110, 'linux');
    switchDaemonRuntimeCurrentPointer(userRoot, user120, 'linux');

    const wrapperPath = join(binDir, 'imcodes');
    installImcodesCliWrapper({
      platform: 'linux',
      wrapperPath,
      runtimeRoot: sysRoot,
    });

    const outUserNewer = execFileSync(wrapperPath, ['--version'], {
      env: { PATH: '/nonexistent', HOME: join(root, 'empty-home'), IMCODES_HOME: userStateDir },
      encoding: 'utf8',
    }).trim();
    expect(outUserNewer).toBe('1.2.0');

    // Now system upgrades to 1.5.0 -> wrapper chooses system 1.5.0 over older user 1.2.0
    const sys150 = join(sysRoot, 'releases', '1.5.0');
    writeRunnableTree(sys150, '1.5.0');
    switchDaemonRuntimeCurrentPointer(sysRoot, sys150, 'linux');

    const outSysNewer = execFileSync(wrapperPath, ['--version'], {
      env: { PATH: '/nonexistent', HOME: join(root, 'empty-home'), IMCODES_HOME: userStateDir },
      encoding: 'utf8',
    }).trim();
    expect(outSysNewer).toBe('1.5.0');
  });

  // ── Round 2 Rework Causal Counterexample Tests (F1–F6) ───────────────────────────────────────────

  it('[F1] loads canonical server.json (workerUrl wss:// -> https://) inside IMCODES_HOME with no explicit source', async () => {
    const root = makeTempDir('imcodes-rt-f1-');
    const stateDir = join(root, 'state');
    const runtimeRoot = join(root, 'daemon-runtime');
    const rel110 = join(runtimeRoot, 'releases', '1.1.0');
    const curLayout = writeRunnableTree(rel110, '1.1.0');
    switchDaemonRuntimeCurrentPointer(runtimeRoot, rel110, 'linux');

    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(stateDir, 'server.json'),
      JSON.stringify({
        serverId: 'srv-canon-1',
        token: 'tok-canon-1',
        workerUrl: 'wss://127.0.0.1:9/worker',
        serverName: 'Test Server',
        boundAt: Date.now(),
      }),
    );

    // Without source override, canonical server.json must NOT return daemon_runtime_source_not_configured;
    // it actually attempts connecting to https://127.0.0.1:9 (which fails connection refused, proving workerUrl resolved!).
    await expect(upgradeBundledDaemonRuntime({
      platform: 'linux',
      arch: process.arch,
      currentVersion: '1.1.0',
      execPath: curLayout.nodePath,
      entryScriptPath: curLayout.entryPath,
      runtimeRootOverride: runtimeRoot,
      userHome: root,
      env: { ...process.env, IMCODES_HOME: stateDir },
    })).rejects.toThrow();

    // Symlinked server.json MUST be rejected -> falls back to daemon_runtime_source_not_configured
    const realCred = join(root, 'elsewhere.json');
    writeFileSync(realCred, JSON.stringify({ serverId: 'x', token: 'y', workerUrl: 'https://im.example' }));
    rmSync(join(stateDir, 'server.json'));
    symlinkSync(realCred, join(stateDir, 'server.json'));
    const symRes = await upgradeBundledDaemonRuntime({
      platform: 'linux',
      arch: process.arch,
      currentVersion: '1.1.0',
      execPath: curLayout.nodePath,
      entryScriptPath: curLayout.entryPath,
      runtimeRootOverride: runtimeRoot,
      userHome: root,
      env: { ...process.env, IMCODES_HOME: stateDir },
    });
    expect(symRes).toMatchObject({ status: 'fallback_legacy_cli', reason: 'daemon_runtime_source_not_configured' });
  });

  it('[F2] accepts real createDaemonRuntimeManifest through server catalog + local dir and rejects tampered files/old custom schema', async () => {
    const root = makeTempDir('imcodes-rt-f2-');
    const catalogRoot = join(root, 'catalog');
    const buildRoot = makeTempDir('imcodes-rt-f2-build-');
    const built = await buildRuntimeFeedArtifact(buildRoot, '1.2.0', {
      archiveOut: { dir: catalogRoot, includeReleaseManifest: true, targetSubdir: true },
    });
    const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
    const target = `linux-${arch}` as const;

    // 1. Server catalog validates the exact same real manifest generated by scripts/daemon-runtime-artifacts.mjs
    const catManifest = await openDaemonRuntimeArtifact(catalogRoot, target, true);
    expect(catManifest.status).toBe('ok');
    if (catManifest.status === 'ok') {
      expect(catManifest.version).toBe('1.2.0');
      await catManifest.close();
    }

    // 2. Old custom schema { target, archive } MUST be rejected cleanly
    const badFeed = makeTempDir('imcodes-rt-f2-badschema-');
    writeFileSync(join(badFeed, daemonRuntimeManifestFilename(target)), JSON.stringify({
      schemaVersion: 1,
      target: { os: 'linux', arch, nodeRelativePath: 'bin/node', entryRelativePath: 'package/dist/src/index.js' },
      archive: { format: 'tar.gz', fileName: `daemon-runtime-${target}.tar.gz`, size: 10, sha256: 'a'.repeat(64) },
      build: { commit: 'abcdef1', version: '1.2.0' },
    }));
    const runtimeRoot = join(root, 'daemon-runtime');
    const rel110 = join(runtimeRoot, 'releases', '1.1.0');
    const curLayout = writeRunnableTree(rel110, '1.1.0');
    switchDaemonRuntimeCurrentPointer(runtimeRoot, rel110, 'linux');

    await expect(upgradeBundledDaemonRuntime({
      platform: 'linux',
      arch: process.arch,
      currentVersion: '1.1.0',
      execPath: curLayout.nodePath,
      entryScriptPath: curLayout.entryPath,
      runtimeRootOverride: runtimeRoot,
      source: { kind: 'local', dir: badFeed },
    })).rejects.toThrow(/daemon_runtime_manifest_invalid/);

    // 3. Tampered file inside archive matching stale manifest fails files digest check BEFORE touching current
    await expect(upgradeBundledDaemonRuntime({
      platform: 'linux',
      arch: process.arch,
      currentVersion: '1.1.0',
      execPath: curLayout.nodePath,
      entryScriptPath: curLayout.entryPath,
      runtimeRootOverride: runtimeRoot,
      source: { kind: 'local', dir: catalogRoot },
      extractArchive: ({ destDir }) => {
        execFileSync('tar', ['-xzf', built.archivePath, '-C', destDir], { stdio: 'pipe' });
        writeFileSync(join(destDir, 'package', 'dist', 'src', 'cli.js'), '// TAMPERED!\n');
      },
    })).rejects.toThrow(/daemon_runtime_manifest_files_digest_mismatch/);
    expect(readlinkSync(join(runtimeRoot, 'current'))).toBe(resolve(rel110));
  });

  it('[F3] aligns systemd, launchd, and Windows watchdog across user_fallback & restores on rollback; scoped restarts isolate profiles', async () => {
    // Part A: Linux scoped systemd rewrite forward & rollback restoration
    const rootLinux = makeTempDir('imcodes-rt-f3-linux-');
    const sysRootL = join(rootLinux, 'sys', 'daemon-runtime');
    const rel110L = join(sysRootL, 'releases', '1.1.0');
    const sysLayoutL = writeRunnableTree(rel110L, '1.1.0');
    switchDaemonRuntimeCurrentPointer(sysRootL, rel110L, 'linux');
    chmodSync(sysRootL, 0o555);
    chmodRestore.push({ path: sysRootL, mode: 0o755 });

    const homeL = join(rootLinux, 'home');
    const scopedStateL = join(homeL, 'custom-state');
    const userSvcDir = join(homeL, '.config', 'systemd', 'user');
    mkdirSync(userSvcDir, { recursive: true });
    mkdirSync(scopedStateL, { recursive: true });

    const restartCmdDefault = buildPosixRestartCommand({
      platform: 'linux',
      home: homeL,
      stateDir: join(homeL, '.imcodes'),
    });
    const scopedUnitPath = imcodesStateDirForHome(homeL, { HOME: homeL, IMCODES_HOME: scopedStateL });
    void scopedUnitPath;

    const unitContentOrig = '[Unit]\nDescription=imcodes\n[Service]\nExecStart=/opt/imcodes/daemon-runtime/current/bin/node /opt/imcodes/daemon-runtime/current/package/dist/src/index.js start --foreground\n';
    const { resolvePosixDaemonServicePaths } = await import('../../src/util/posix-daemon-service.js');
    const svcInfo = resolvePosixDaemonServicePaths({ HOME: homeL, IMCODES_HOME: scopedStateL });
    const svcUnitPath = join(userSvcDir, svcInfo.systemdUnitName);
    writeFileSync(svcUnitPath, unitContentOrig);

    expect(buildPosixRestartCommand({ platform: 'linux', home: homeL, stateDir: scopedStateL })).toContain(svcInfo.systemdUnitName);
    expect(restartCmdDefault).toContain('No user service found');

    const buildL = makeTempDir('imcodes-rt-f3-lb-');
    const feedL = makeTempDir('imcodes-rt-f3-lf-');
    await buildRuntimeFeedArtifact(buildL, '1.2.0', { archiveOut: { dir: feedL } });

    const capturedUnitStatesDuringRestarts: string[] = [];
    const rbRes = await upgradeBundledDaemonRuntime({
      platform: 'linux',
      arch: process.arch,
      currentVersion: '1.1.0',
      execPath: sysLayoutL.nodePath,
      entryScriptPath: sysLayoutL.entryPath,
      runtimeRootOverride: sysRootL,
      userHome: homeL,
      env: { ...process.env, HOME: homeL, IMCODES_HOME: scopedStateL },
      source: { kind: 'local', dir: feedL },
      restartService: async () => {
        capturedUnitStatesDuringRestarts.push(readFileSync(svcUnitPath, 'utf8'));
      },
      healthCheck: async (ctx) => {
        if (ctx.phase === 'post_restart') throw new Error('boom');
      },
    });
    expect(rbRes).toMatchObject({ status: 'rolled_back', rolledBack: true });
    expect(capturedUnitStatesDuringRestarts).toHaveLength(2);
    expect(capturedUnitStatesDuringRestarts[0]).toContain(join(scopedStateL, 'daemon-runtime', 'current', 'bin', 'node'));
    // After rollback, exact original ExecStart must be restored BEFORE rollback restart!
    expect(capturedUnitStatesDuringRestarts[1]).toBe(unitContentOrig);
    expect(readFileSync(svcUnitPath, 'utf8')).toBe(unitContentOrig);

    // Part B: macOS LaunchAgent ProgramArguments alignment + rollback restoration
    const rootMac = makeTempDir('imcodes-rt-f3-mac-');
    const homeM = join(rootMac, 'home');
    const stateM = join(homeM, '.imcodes');
    const plistPath = join(homeM, 'Library', 'LaunchAgents', 'imcodes.daemon.plist');
    mkdirSync(join(homeM, 'Library', 'LaunchAgents'), { recursive: true });
    const origPlist = `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>\n  <key>Label</key><string>imcodes.daemon</string>\n  <key>ProgramArguments</key>\n  <array>\n    <string>/opt/old/node</string>\n    <string>/opt/old/index.js</string>\n  </array>\n</dict></plist>\n`;
    writeFileSync(plistPath, origPlist);
    const { prepareServiceLaunchTarget, restoreServiceLaunchTarget } = await import('../../src/daemon/daemon-runtime-upgrade.js');
    const macBackup = prepareServiceLaunchTarget({
      kind: 'launchd',
      filePath: plistPath,
      programArguments: ['/user/new/bin/node', '/user/new/package/dist/src/index.js', 'start', '--foreground'],
    });
    expect(readFileSync(plistPath, 'utf8')).toContain('/user/new/bin/node');
    expect(restoreServiceLaunchTarget(macBackup)).toBe(true);
    expect(readFileSync(plistPath, 'utf8')).toBe(origPlist);

    // Part C: Windows daemon-watchdog.cmd BOM-free rewrite + rollback restoration
    const wdPath = join(stateM, 'daemon-watchdog.cmd');
    mkdirSync(stateM, { recursive: true });
    writeFileSync(wdPath, '@echo off\r\nREM old watchdog\r\n');
    const winBackup = prepareServiceLaunchTarget({
      kind: 'windows_watchdog',
      filePath: wdPath,
      watchdogContent: '@echo off\r\nchcp 65001 >nul 2>&1\r\ncall "C:\\Users\\dev\\.imcodes\\daemon-runtime\\current\\node.exe" "C:\\Users\\dev\\.imcodes\\daemon-runtime\\current\\package\\dist\\src\\index.js" start --foreground\r\n',
    });
    const wdBytes = readFileSync(wdPath);
    expect(wdBytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(false);
    expect(wdBytes.toString('utf8')).toContain('daemon-runtime\\current\\node.exe');
    expect(restoreServiceLaunchTarget(winBackup)).toBe(true);
    expect(readFileSync(wdPath, 'utf8')).toBe('@echo off\r\nREM old watchdog\r\n');
  });

  it('[F4] preserves existing real-directory current payload across switch & rollback without creating current -> current self-loop', async () => {
    const root = makeTempDir('imcodes-rt-f4-realdir-');
    const runtimeRoot = join(root, 'daemon-runtime');
    const realCurrent = join(runtimeRoot, 'current');
    // Unpacked real directory (NOT a symlink!) with no prior releases/1.1.0 directory
    const origLayout = writeRunnableTree(realCurrent, '1.1.0');
    writeFileSync(join(realCurrent, 'package', 'sentinel.txt'), 'preserve-me-1.1.0');

    const build120 = makeTempDir('imcodes-rt-f4-120-');
    const feed120 = makeTempDir('imcodes-rt-f4-feed-');
    await buildRuntimeFeedArtifact(build120, '1.2.0', { archiveOut: { dir: feed120 } });

    const res = await upgradeBundledDaemonRuntime({
      platform: 'linux',
      arch: process.arch,
      currentVersion: '1.1.0',
      execPath: origLayout.nodePath,
      entryScriptPath: origLayout.entryPath,
      runtimeRootOverride: runtimeRoot,
      source: { kind: 'local', dir: feed120 },
      healthCheck: async (ctx) => {
        if (ctx.phase === 'post_restart') throw new Error('post_restart_fail');
      },
    });

    expect(res).toMatchObject({ status: 'rolled_back', rolledBack: true });
    if (res.status === 'rolled_back') {
      expect(res.restoredTarget).toBeTruthy();
      expect(resolve(res.restoredTarget!)).not.toBe(resolve(realCurrent));
    }
    const ptr = readCurrentPointerTarget(runtimeRoot);
    expect(ptr.targetPath).toBeTruthy();
    expect(resolve(ptr.targetPath!)).not.toBe(resolve(realCurrent));
    expect(readFileSync(join(realCurrent, 'package', 'sentinel.txt'), 'utf8')).toBe('preserve-me-1.1.0');
    expect(rollbackDaemonRuntimeCurrentPointer).toBeTypeOf('function');
  });

  it('[F5] enforces cross-process single-flight lock without foreign unlink and writes last-upgrade-at sentinel', async () => {
    const root = makeTempDir('imcodes-rt-f5-lock-');
    const stateDir = join(root, 'state');
    const runtimeRoot = join(root, 'daemon-runtime');
    const rel110 = join(runtimeRoot, 'releases', '1.1.0');
    const curLayout = writeRunnableTree(rel110, '1.1.0');
    switchDaemonRuntimeCurrentPointer(runtimeRoot, rel110, 'linux');

    const build120 = makeTempDir('imcodes-rt-f5-120-');
    const feed120 = makeTempDir('imcodes-rt-f5-feed-');
    await buildRuntimeFeedArtifact(build120, '1.2.0', { archiveOut: { dir: feed120 } });

    const held = acquireRuntimeUpgradeLock(stateDir, { mode: 'external_actor' });
    // Foreign release token cannot delete held lock
    expect(releaseRuntimeUpgradeLock(stateDir, 'wrong-token')).toBe(false);
    expect(existsSync(join(stateDir, DAEMON_RUNTIME_LOCK_DIR_NAME))).toBe(true);

    // Concurrent upgrade fails cleanly while lock is active and never removes releases
    await expect(upgradeBundledDaemonRuntime({
      platform: 'linux',
      arch: process.arch,
      currentVersion: '1.1.0',
      execPath: curLayout.nodePath,
      entryScriptPath: curLayout.entryPath,
      runtimeRootOverride: runtimeRoot,
      userHome: root,
      env: { ...process.env, IMCODES_HOME: stateDir },
      source: { kind: 'local', dir: feed120 },
    })).rejects.toThrow(/daemon_runtime_upgrade_in_progress/);
    expect(existsSync(rel110)).toBe(true);

    // Owner release cleans up, allowing upgrade to proceed & write cooldown sentinel
    expect(releaseRuntimeUpgradeLock(stateDir, held.ownerToken)).toBe(true);
    const okRes = await upgradeBundledDaemonRuntime({
      platform: 'linux',
      arch: process.arch,
      currentVersion: '1.1.0',
      execPath: curLayout.nodePath,
      entryScriptPath: curLayout.entryPath,
      runtimeRootOverride: runtimeRoot,
      userHome: root,
      env: { ...process.env, IMCODES_HOME: stateDir },
      source: { kind: 'local', dir: feed120 },
      now: () => 1700000123456,
    });
    expect(okRes).toMatchObject({ status: 'upgraded', targetVersion: '1.2.0' });
    expect(readFileSync(join(stateDir, UPGRADE_COOLDOWN_SENTINEL_FILE), 'utf8').trim()).toBe('1700000123456');
  });

  it('[F6] resolves eligible writable legacy npm CLI fallback cleanly and blocks read-only / missing / git fallback paths', () => {
    const root = makeTempDir('imcodes-rt-f6-');

    // 1. Missing npm CLI -> ineligible
    const emptyRes = resolveLegacyNpmCliFallback({
      platform: 'linux',
      env: { PATH: '/nonexistent' },
      userHome: root,
    });
    expect(emptyRes).toMatchObject({ eligible: false, reason: 'legacy_npm_cli_missing' });

    // 2. Writable custom prefix -> eligible
    const prefix = join(root, 'npm-global');
    const pkgDir = join(prefix, 'lib', 'node_modules', 'imcodes');
    const binDir = join(prefix, 'bin');
    mkdirSync(join(pkgDir, 'dist', 'src'), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'imcodes', version: '0.1.2' }));
    writeFileSync(join(pkgDir, 'dist', 'src', 'cli.js'), '// cli\n');
    writeFileSync(join(binDir, 'node'), '#!/bin/sh\n', { mode: 0o755 });
    const eligibleRes = resolveLegacyNpmCliFallback({
      platform: 'linux',
      env: { NPM_CONFIG_PREFIX: prefix, PATH: binDir },
      userHome: root,
    });
    expect(eligibleRes).toMatchObject({
      eligible: true,
      pkgDir,
      prefixDir: prefix,
      nodeBin: join(binDir, 'node'),
    });

    // 3. Read-only system prefix -> blocked cleanly (never mutates system dir)
    chmodSync(join(prefix, 'lib', 'node_modules'), 0o555);
    chmodRestore.push({ path: join(prefix, 'lib', 'node_modules'), mode: 0o755 });
    const roRes = resolveLegacyNpmCliFallback({
      platform: 'linux',
      env: { NPM_CONFIG_PREFIX: prefix, PATH: binDir },
      userHome: root,
    });
    expect(roRes).toMatchObject({ eligible: false, reason: 'legacy_npm_cli_read_only' });
  });

  it('[F3-R2] verifies real daemon.lock.json identity, fails closed on PID reuse/probe errors, and recovers unserviced + first user_fallback rollbacks', { timeout: process.platform === 'darwin' && process.arch === 'x64' ? 60_000 : 30_000 }, async () => {
    const root = makeTempDir('imcodes-rt-f3r2-');
    const stateDir = join(root, 'state');
    mkdirSync(stateDir, { recursive: true });

    // 1. Positive matched-owner identity using acquireInstanceLock + real kill via stopVerifiedDaemon
    const liveChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore' });
    try {
      const liveStartToken = probeProcessStartToken(liveChild.pid!, hostPlatform);
      expect(liveStartToken).toBeTruthy();
      const staleToken = mismatchedStartTokenForHost();
      writeFileSync(join(stateDir, 'daemon.pid'), `${liveChild.pid}\n`);
      writeFileSync(
        join(stateDir, 'daemon.lock.json'),
        JSON.stringify({
          version: 1,
          pid: liveChild.pid,
          startToken: liveStartToken,
          acquiredAt: Date.now(),
          socketPath: join(stateDir, 'daemon.sock'),
          sessionIds: [],
          residualResources: [],
        }),
      );
      const verified = readVerifiedDaemonIdentity(stateDir, hostPlatform);
      expect(verified).toMatchObject({
        pid: liveChild.pid,
        startToken: liveStartToken,
        source: 'daemon_lock',
      });

      // Own-lock sanity via real acquireInstanceLock on current process
      const lockStateDir = join(root, 'own-lock');
      mkdirSync(lockStateDir, { recursive: true });
      const lockHandle = await acquireInstanceLock({
        socketPath: join(lockStateDir, 'daemon.sock'),
        metadataPath: join(lockStateDir, 'daemon.lock.json'),
        pidPath: join(lockStateDir, 'daemon.pid'),
      });
      try {
        const ownVerified = readVerifiedDaemonIdentity(lockStateDir, process.platform);
        expect(ownVerified?.pid).toBe(process.pid);
        expect(ownVerified?.startToken).toBe(lockHandle.identity.startToken);
      } finally {
        await releaseInstanceLock(lockHandle);
      }

      // 2. PID-reuse & missing/malformed/cross-scheme fail-closed negative counterexamples:
      // 2a. Mismatched startToken on live child MUST return null and MUST NOT kill unrelated live process!
      writeFileSync(
        join(stateDir, 'daemon.lock.json'),
        JSON.stringify({
          version: 1,
          pid: liveChild.pid,
          startToken: staleToken,
          acquiredAt: Date.now(),
          socketPath: join(stateDir, 'daemon.sock'),
          sessionIds: [],
          residualResources: [],
        }),
      );
      expect(readVerifiedDaemonIdentity(stateDir, hostPlatform)).toBeNull();
      expect(stopVerifiedDaemon({ pid: liveChild.pid!, startToken: staleToken }, { platform: hostPlatform, graceMs: 100 })).toBe(false);
      expect(() => process.kill(liveChild.pid!, 0)).not.toThrow();

      // 2b. Legacy runtime:* scheme and cross-scheme rejected fail-closed
      writeFileSync(
        join(stateDir, 'daemon.lock.json'),
        JSON.stringify({
          version: 1,
          pid: liveChild.pid,
          startToken: 'runtime:12345',
          acquiredAt: Date.now(),
          socketPath: join(stateDir, 'daemon.sock'),
          sessionIds: [],
          residualResources: [],
        }),
      );
      expect(readVerifiedDaemonIdentity(stateDir, hostPlatform)).toBeNull();
      expect(ownerMatchesLiveProcess({ pid: liveChild.pid!, startToken: 'ps:Mon Jan  1 00:00:00 2026' }, 'linux')).toBe(false);

      // 2c. Bare daemon.pid with missing daemon.lock.json rejected fail-closed
      rmSync(join(stateDir, 'daemon.lock.json'), { force: true });
      expect(readVerifiedDaemonIdentity(stateDir, hostPlatform)).toBeNull();

      // 2d. Stop actually terminates when verified identity matches
      writeFileSync(
        join(stateDir, 'daemon.lock.json'),
        JSON.stringify({
          version: 1,
          pid: liveChild.pid,
          startToken: liveStartToken,
          acquiredAt: Date.now(),
          socketPath: join(stateDir, 'daemon.sock'),
          sessionIds: [],
          residualResources: [],
        }),
      );
      expect(stopVerifiedDaemon({ pid: liveChild.pid!, startToken: liveStartToken! }, { platform: hostPlatform, graceMs: 1000 })).toBe(true);
    } finally {
      try { liveChild.kill('SIGKILL'); } catch { /* ignore */ }
    }

    // 3. Reaped Z/X states and 3-platform probe failures fail closed as unknown (never alive spoof)
    expect(linuxProcStatLiveness('123 (node) Z 1 1 1 0 -1 0 0 0 0 0 0 0 0 20 0 1 0 9999 0')).toEqual({
      status: 'reclaimable',
      reason: 'reaped',
      startToken: 'linux:0',
    });
    expect(psLiveness('X   Mon Nov 14 10:00:00 2026')).toEqual({
      status: 'reclaimable',
      reason: 'reaped',
      startToken: 'ps:Mon Nov 14 10:00:00 2026',
    });
    expect(linuxProcStatLiveness('malformed-proc-stat')).toEqual({ status: 'unknown', reason: 'proc-stat-malformed' });
    expect(probeProcessLivenessWithExec(999999999, 'linux')).toEqual({ status: 'reclaimable', reason: 'absent' });
    expect(probeProcessLivenessWithExec(-1, 'linux')).toEqual({ status: 'unknown', reason: 'invalid-pid' });
    expect(probeProcessLivenessWithExec(process.pid, 'darwin', () => { throw new Error('ps_denied'); })).toEqual({
      status: 'unknown',
      reason: 'ps-failed:unknown',
    });
    expect(probeProcessLivenessWithExec(process.pid, 'win32', () => { throw new Error('ps_denied'); })).toEqual({
      status: 'unknown',
      reason: 'powershell-failed',
    });
    expect(ownerMatchesLiveProcess({ pid: 999999999, startToken: 'linux:1' }, 'linux')).toBe(false);

    // 4. First user_fallback rollback restarts old daemon and verifies recovered daemon.lock.json + daemon-runtime.json
    const sysRoot = join(root, 'sys', 'daemon-runtime');
    const rel110 = join(sysRoot, 'releases', '1.1.0');
    const sysLayout = writeRunnableTree(rel110, '1.1.0');
    writeFileSync(
      sysLayout.entryPath,
      [
        "const fs = require('fs');",
        "const path = require('path');",
        "if (process.argv.includes('--version')) { console.log('1.1.0'); process.exit(0); }",
        'const home = process.env.IMCODES_HOME;',
        'fs.mkdirSync(home, { recursive: true });',
        'const pid = process.pid;',
        'const now = Date.now();',
        `(async () => {`,
        `  const { probeProcessStartToken } = await import(${JSON.stringify(LOCK_IDENTITY_MODULE_URL)});`,
        '  const startToken = probeProcessStartToken(pid);',
        "  if (!startToken) throw new Error('probeProcessStartToken_failed');",
        "  fs.writeFileSync(path.join(home, 'daemon.pid'), pid + '\\n');",
        "  fs.writeFileSync(path.join(home, 'daemon-runtime.json'), JSON.stringify({ pid, startedAt: now, updatedAt: now, restartCount: 1, version: '1.1.0' }));",
        "  fs.writeFileSync(path.join(home, 'daemon.lock.json'), JSON.stringify({ version: 1, pid, startToken, acquiredAt: now, socketPath: path.join(home, 'daemon.sock'), sessionIds: [], residualResources: [] }));",
        '})().catch((err) => { console.error(err); process.exit(1); });',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    );
    switchDaemonRuntimeCurrentPointer(sysRoot, rel110, hostPlatform);
    chmodSync(sysRoot, 0o555);
    chmodRestore.push({ path: sysRoot, mode: 0o755 });

    const rbHome = join(root, 'home-rb');
    const rbStateDir = join(rbHome, '.imcodes');
    mkdirSync(rbStateDir, { recursive: true });
    const oldDaemonChild = spawn(sysLayout.nodePath, [sysLayout.entryPath, 'start', '--foreground'], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, IMCODES_HOME: rbStateDir },
    });
    oldDaemonChild.unref();
    const waitStart = Date.now();
    while (!existsSync(join(rbStateDir, 'daemon.lock.json')) && Date.now() - waitStart < 10_000) {
      await new Promise((r) => setTimeout(r, 25));
    }

    const build120 = makeTempDir('imcodes-rt-f3r2-120-');
    const feed120 = makeTempDir('imcodes-rt-f3r2-feed-');
    await buildRuntimeFeedArtifact(build120, '1.2.0', { os: hostPlatform, archiveOut: { dir: feed120 } });

    let userFbRollback: Awaited<ReturnType<typeof upgradeBundledDaemonRuntime>>;
    try {
      userFbRollback = await upgradeBundledDaemonRuntime({
        platform: hostPlatform,
        arch: process.arch,
        currentVersion: '1.1.0',
        execPath: sysLayout.nodePath,
        entryScriptPath: sysLayout.entryPath,
        runtimeRootOverride: sysRoot,
        userHome: rbHome,
        env: { IMCODES_HOME: rbStateDir },
        source: { kind: 'local', dir: feed120 },
        healthCheckTimeoutMs: 4000,
        settleMs: 100,
      });
    } finally {
      try { process.kill(oldDaemonChild.pid!, 'SIGKILL'); } catch { /* ignore */ }
      try {
        const rbNewPid = Number(readFileSync(join(rbStateDir, 'daemon.pid'), 'utf8').trim());
        if (rbNewPid > 0) process.kill(rbNewPid, 'SIGKILL');
      } catch { /* cleanup */ }
    }
    expect(userFbRollback!).toMatchObject({ status: 'rolled_back', rolledBack: true, rollbackVerified: true });
    expect(existsSync(join(rbStateDir, 'daemon-runtime', 'current'))).toBe(false);

    // 5. Detached rollback unserviced recovery + rollback_failed state when old daemon fails to restart
    const detRoot = makeTempDir('imcodes-rt-f3r2-det-');
    const detState = join(detRoot, 'state');
    mkdirSync(detState, { recursive: true });
    const detRuntime = join(detRoot, 'daemon-runtime');
    const det110 = join(detRuntime, 'releases', '1.1.0');
    const det120 = join(detRuntime, 'releases', '1.2.0');
    const lay110 = writeRunnableTree(det110, '1.1.0');
    writeRunnableTree(det120, '1.2.0');
    switchDaemonRuntimeCurrentPointer(detRuntime, det110, hostPlatform);

    const detStateRestoreScript = join(detRoot, 'det-old-110.sh');
    writeFakeDaemonScript(detStateRestoreScript, detState, '1.1.0', true);
    const failThenRestoreScript = join(detRoot, 'fail-new-restore-old.sh');
    writeFileSync(
      failThenRestoreScript,
      `#!/bin/sh
TARGET="$(readlink ${JSON.stringify(join(detRuntime, 'current'))})"
case "$TARGET" in
  *1.2.0*) exit 1 ;;
  *) exec ${JSON.stringify(detStateRestoreScript)} ;;
esac
`,
      { mode: 0o755 },
    );
    const detScriptDir = mkdtempSync(join(detRoot, 'script-'));
    const launchedUnserviced = await launchDetachedDaemonRuntimeSwitchRunner({
      scriptDir: detScriptDir,
      platform: hostPlatform,
      runtimeRoot: detRuntime,
      stagedReleaseDir: det120,
      previousTarget: det110,
      previousVersion: '1.1.0',
      previousNodePath: lay110.nodePath,
      previousEntryPath: lay110.entryPath,
      wasRunning: true,
      targetVersion: '1.2.0',
      stateDir: detState,
      homeDir: detRoot,
      keepTargets: [det120, det110],
      restartCommand: JSON.stringify(failThenRestoreScript).slice(1, -1),
      healthCheckTimeoutMs: 3000,
      settleMs: 100,
      spawnRunner: () => {},
    });
    let detExit = 0;
    try {
      execFileSync(process.execPath, [launchedUnserviced.scriptPath, join(detScriptDir, 'runtime-upgrade.json')], {
        stdio: 'pipe',
        timeout: 15_000,
      });
    } catch (err) {
      detExit = (err as { status?: number }).status ?? 1;
    }
    const restoredDetPid = Number(readFileSync(join(detState, 'daemon.pid'), 'utf8').trim());
    try { process.kill(restoredDetPid, 'SIGKILL'); } catch { /* cleanup */ }
    expect(detExit).toBe(1);
    expect(realpathSync(join(detRuntime, 'current'))).toBe(realpathSync(det110));
    const swStateOk = JSON.parse(readFileSync(join(detRuntime, DAEMON_RUNTIME_SWITCH_STATE_FILE), 'utf8'));
    expect(swStateOk.phase).toBe('rolled_back');

    // Also test rollback_failed when rollback daemon never becomes healthy
    const alwaysFailScript = join(detRoot, 'always-fail.sh');
    writeFileSync(alwaysFailScript, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const detFailScriptDir = mkdtempSync(join(detRoot, 'script-rb-fail-'));
    const launchedRbFail = await launchDetachedDaemonRuntimeSwitchRunner({
      scriptDir: detFailScriptDir,
      platform: hostPlatform,
      runtimeRoot: detRuntime,
      stagedReleaseDir: det120,
      previousTarget: det110,
      previousVersion: '1.1.0',
      wasRunning: true,
      targetVersion: '1.2.0',
      stateDir: detState,
      homeDir: detRoot,
      keepTargets: [det120, det110],
      restartCommand: alwaysFailScript,
      healthCheckTimeoutMs: 800,
      settleMs: 100,
      spawnRunner: () => {},
    });
    let rbFailExit = 0;
    try {
      execFileSync(process.execPath, [launchedRbFail.scriptPath, join(detFailScriptDir, 'runtime-upgrade.json')], {
        stdio: 'pipe',
        timeout: 15_000,
      });
    } catch (err) {
      rbFailExit = (err as { status?: number }).status ?? 1;
    }
    expect(rbFailExit).toBe(1);
    const swStateFail = JSON.parse(readFileSync(join(detRuntime, DAEMON_RUNTIME_SWITCH_STATE_FILE), 'utf8'));
    expect(swStateFail.phase).toBe('rollback_failed');
  });

  it('[F4-R2] preserves migrated real-dir current target in detached switch/prune/rollback and recovers crash between renames', async () => {
    const root = makeTempDir('imcodes-rt-f4r2-');
    const stateDir = join(root, 'state');
    mkdirSync(stateDir, { recursive: true });
    const runtimeRoot = join(root, 'daemon-runtime');
    const realCurrent = join(runtimeRoot, 'current');
    const rel100 = join(runtimeRoot, 'releases', '1.0.0');
    const rel120 = join(runtimeRoot, 'releases', '1.2.0');
    writeRunnableTree(realCurrent, '1.1.0');
    writeFileSync(join(realCurrent, 'package', 'sentinel.txt'), 'preserve-me-1.1.0', 'utf8');
    writeRunnableTree(rel100, '1.0.0');
    writeRunnableTree(rel120, '1.2.0');

    // 1. Detached switch with real-dir current and NO cfg.previousTarget:
    // MUST preserve migrated releases/1.1.0 while pruning 1.0.0, and allow explicit rollback!
    const happyScript = join(root, 'happy-120.sh');
    writeFakeDaemonScript(happyScript, stateDir, '1.2.0', true);
    const scriptDirHappy = mkdtempSync(join(root, 'script-happy-'));
    const launchedHappy = await launchDetachedDaemonRuntimeSwitchRunner({
      scriptDir: scriptDirHappy,
      platform: hostPlatform,
      runtimeRoot,
      stagedReleaseDir: rel120,
      targetVersion: '1.2.0',
      stateDir,
      homeDir: root,
      keepTargets: [rel120],
      restartCommand: happyScript,
      settleMs: 100,
      spawnRunner: () => {},
    });
    execFileSync(process.execPath, [launchedHappy.scriptPath, join(scriptDirHappy, 'runtime-upgrade.json')], {
      stdio: 'pipe',
      timeout: 15_000,
    });
    const happyPid = Number(readFileSync(join(stateDir, 'daemon.pid'), 'utf8').trim());
    try { process.kill(happyPid, 'SIGKILL'); } catch { /* cleanup */ }

    expect(realpathSync(join(runtimeRoot, 'current'))).toBe(realpathSync(rel120));
    expect(existsSync(join(runtimeRoot, 'releases', '1.0.0'))).toBe(false);
    expect(readFileSync(join(runtimeRoot, 'releases', '1.1.0', 'package', 'sentinel.txt'), 'utf8')).toBe('preserve-me-1.1.0');

    const explicitRb = rollbackDaemonRuntimeCurrentPointer(runtimeRoot, undefined, hostPlatform);
    expect(realpathSync(explicitRb.restoredTarget!)).toBe(realpathSync(join(runtimeRoot, 'releases', '1.1.0')));
    expect(readFileSync(join(runtimeRoot, 'current', 'package', 'sentinel.txt'), 'utf8')).toBe('preserve-me-1.1.0');

    // 2. Crash-between-renames simulation (.switch-state.json phase='switching', missing current) recovers cleanly
    const rel110 = join(runtimeRoot, 'releases', '1.1.0');
    rmSync(join(runtimeRoot, 'current'), { force: true });
    writeFileSync(
      join(runtimeRoot, DAEMON_RUNTIME_SWITCH_STATE_FILE),
      JSON.stringify({
        version: 1,
        phase: 'switching',
        previousTarget: rel110,
        previousVersion: '1.1.0',
        targetDir: rel120,
        startedAt: Date.now(),
      }),
    );
    const recovered = recoverInterruptedDaemonRuntimeSwitch(runtimeRoot, hostPlatform);
    expect(recovered.recovered).toBe(true);
    expect(realpathSync(join(runtimeRoot, 'current'))).toBe(realpathSync(rel110));

    // 3. Detached switch on a new real-dir current where target 1.2.0 starts with wrong version -> auto-rollback restores migrated 1.1.0!
    const rootBad = makeTempDir('imcodes-rt-f4r2-bad-');
    const stateBad = join(rootBad, 'state');
    mkdirSync(stateBad, { recursive: true });
    const rtBad = join(rootBad, 'daemon-runtime');
    const curBad = join(rtBad, 'current');
    const bad120 = join(rtBad, 'releases', '1.2.0');
    writeRunnableTree(curBad, '1.1.0');
    writeFileSync(join(curBad, 'package', 'sentinel.txt'), 'preserve-on-bad-1.1.0', 'utf8');
    writeRunnableTree(bad120, '1.2.0');
    const badVerScript = join(rootBad, 'bad-ver.sh');
    writeFakeDaemonScript(badVerScript, stateBad, '1.1.0', true);
    const scriptDirBad = mkdtempSync(join(rootBad, 'script-bad-'));
    const launchedBad = await launchDetachedDaemonRuntimeSwitchRunner({
      scriptDir: scriptDirBad,
      platform: hostPlatform,
      runtimeRoot: rtBad,
      stagedReleaseDir: bad120,
      targetVersion: '1.2.0',
      stateDir: stateBad,
      homeDir: rootBad,
      keepTargets: [bad120],
      restartCommand: badVerScript,
      healthCheckTimeoutMs: 1000,
      settleMs: 100,
      spawnRunner: () => {},
    });
    let badExit = 0;
    try {
      execFileSync(process.execPath, [launchedBad.scriptPath, join(scriptDirBad, 'runtime-upgrade.json')], {
        stdio: 'pipe',
        timeout: 15_000,
      });
    } catch (err) {
      badExit = (err as { status?: number }).status ?? 1;
    }
    const badPid = Number(readFileSync(join(stateBad, 'daemon.pid'), 'utf8').trim());
    try { process.kill(badPid, 'SIGKILL'); } catch { /* cleanup */ }
    expect(badExit).toBe(1);
    expect(readFileSync(join(rtBad, 'current', 'package', 'sentinel.txt'), 'utf8')).toBe('preserve-on-bad-1.1.0');
  });

  it('[F6-R2] resolves Windows .cmd PATH/AppData/custom prefixes without NPM_CONFIG_PREFIX and binds targets in POSIX/Windows runners without git pull', async () => {
    const root = makeTempDir('imcodes-rt-f6r2-');

    const createWinPrefix = (prefixDir: string, ver = '0.1.2') => {
      mkdirSync(join(prefixDir, 'node_modules', 'imcodes', 'dist', 'src'), { recursive: true });
      writeFileSync(join(prefixDir, 'imcodes.cmd'), '@echo off\nnode "%~dp0\\node_modules\\imcodes\\dist\\src\\cli.js" %*\n');
      writeFileSync(join(prefixDir, 'node.exe'), 'fake-node');
      writeFileSync(join(prefixDir, 'node_modules', 'imcodes', 'package.json'), JSON.stringify({ name: 'imcodes', version: ver }));
      writeFileSync(join(prefixDir, 'node_modules', 'imcodes', 'dist', 'src', 'cli.js'), '// cli\n');
    };

    // 1. Windows normal `<prefix>\\imcodes.cmd` on PATH without NPM_CONFIG_PREFIX
    const pathPrefix = join(root, 'win-path-prefix');
    createWinPrefix(pathPrefix);
    const winPathRes = resolveLegacyNpmCliFallback({
      platform: 'win32',
      env: { PATH: `${pathPrefix};C:\\Windows\\System32` },
      userHome: root,
    });
    expect(winPathRes).toMatchObject({
      eligible: true,
      prefixDir: pathPrefix,
      pkgDir: join(pathPrefix, 'node_modules', 'imcodes'),
      nodeBin: join(pathPrefix, 'node.exe'),
    });

    // 2. Windows %APPDATA%\\npm fallback when PATH and NPM_CONFIG_PREFIX are absent
    const roamingDir = join(root, 'Roaming');
    const appDataPrefix = join(roamingDir, 'npm');
    createWinPrefix(appDataPrefix);
    const appDataRes = resolveLegacyNpmCliFallback({
      platform: 'win32',
      env: { APPDATA: roamingDir, PATH: '' },
      userHome: root,
    });
    expect(appDataRes).toMatchObject({
      eligible: true,
      prefixDir: appDataPrefix,
    });

    // 3. Windows custom NPM_CONFIG_PREFIX takes precedence over AppData multi-install
    const customPrefix = join(root, 'custom-npm-prefix');
    createWinPrefix(customPrefix);
    const customWinRes = resolveLegacyNpmCliFallback({
      platform: 'win32',
      env: { NPM_CONFIG_PREFIX: customPrefix, APPDATA: roamingDir, PATH: pathPrefix },
      userHome: root,
    });
    expect(customWinRes).toMatchObject({
      eligible: true,
      prefixDir: customPrefix,
      nodeBin: join(customPrefix, 'node.exe'),
    });

    // 4. POSIX detached runner binds npmPrefix + nodeBin explicitly and never invokes git pull
    const posixScript = buildPosixUpgradeScript({
      logFile: join(root, 'upgrade.log'),
      scriptDir: join(root, 'script-dir'),
      statusFile: join(root, 'upgrade-status.json'),
      registryArg: '',
      pkgSpec: 'imcodes@latest',
      targetVer: 'latest',
      currentVer: '0.1.2',
      oldDaemonPid: null,
      nodeBin: join(pathPrefix, 'bin', 'node'),
      nodeDir: join(pathPrefix, 'bin'),
      stateDir: join(root, 'state'),
      restartCmd: 'true',
      cleanupAfterSec: 60,
      atomicInstallerPath: join(root, 'staged-package-install.mjs'),
      npmPrefix: customPrefix,
    });
    expect(posixScript).toContain('PINNED_NPM_PREFIX=');
    expect(posixScript).toContain(customPrefix);
    expect(posixScript).toContain('export NPM_CONFIG_PREFIX="$PINNED_NPM_PREFIX"');
    expect(posixScript).not.toContain('git pull');

    let launchedPosixOpts: Record<string, unknown> | null = null;
    const fakeScriptDir = makeTempDir('imcodes-rt-f6r2-posix-');
    writeFileSync(join(fakeScriptDir, 'upgrade-result'), 'ok\n');
    await runDetachedPosixUpgrade(
      {
        pkgSpec: 'imcodes@latest',
        targetVer: 'latest',
        registry: null,
        currentVer: '0.1.2',
        platform: 'linux',
        stateDir: join(root, 'state'),
        home: root,
        nodeBin: '/custom/bin/node',
        npmPrefix: '/custom/npm-prefix',
      },
      {
        launch: ((opts) => {
          launchedPosixOpts = opts as unknown as Record<string, unknown>;
          return {
            scriptDir: fakeScriptDir,
            logFile: join(fakeScriptDir, 'upgrade.log'),
            statusFile: join(fakeScriptDir, 'upgrade-status.json'),
            resultFile: join(fakeScriptDir, 'upgrade-result'),
            scriptPath: join(fakeScriptDir, 'upgrade.sh'),
            child: { unref: () => {}, on: () => {} } as unknown as ReturnType<typeof import('../../src/util/posix-upgrade-script.js').launchPosixUpgrade>['child'],
          };
        }),
      },
    );
    expect(launchedPosixOpts).toMatchObject({
      nodeBin: '/custom/bin/node',
      npmPrefix: '/custom/npm-prefix',
    });

    // 5. Windows detached launcher forwards bound npmPrefix + nodeBin cleanly
    let launchedWinOpts: Record<string, unknown> | null = null;
    const winPromise = runDetachedWindowsUpgrade(
      {
        pkgSpec: 'imcodes@latest',
        targetVer: 'latest',
        registry: null,
        npmPrefix: customPrefix,
        nodeBin: join(customPrefix, 'node.exe'),
      },
      {
        followLimitMs: 50,
        pollMs: 10,
        write: () => {},
        launch: ((opts) => {
          launchedWinOpts = opts as unknown as Record<string, unknown>;
          writeFileSync(opts.logFile, '[upgrade-result] ok\n');
          return { runnerCopy: join(opts.scriptDir, 'windows-upgrade-runner.mjs') };
        }) as typeof launchWindowsUpgrade,
      },
    );
    expect(await winPromise).toBe(0);
    expect(launchedWinOpts).toMatchObject({
      npmPrefix: customPrefix,
      nodeBin: join(customPrefix, 'node.exe'),
    });
  });

  it('[F3-R3] dispatches isolated OS host (systemd-run / schtasks XML / launchctl bootstrap) and fails closed before pointer/service mutation', async () => {
    // 1. Linux systemd unit: failing systemd-run fails closed BEFORE changing current pointer or unit file, and releases lock
    const rootLinux = makeTempDir('imcodes-rt-f3r3-linux-');
    const homeL = join(rootLinux, 'home');
    const stateL = join(rootLinux, 'state');
    const runtimeL = join(rootLinux, 'daemon-runtime');
    const rel110 = join(runtimeL, 'releases', '1.1.0');
    const curLayout = writeRunnableTree(rel110, '1.1.0');
    switchDaemonRuntimeCurrentPointer(runtimeL, rel110, 'linux');
    const svcPaths = resolvePosixDaemonServicePaths({ HOME: homeL, IMCODES_HOME: stateL });
    mkdirSync(join(homeL, '.config', 'systemd', 'user'), { recursive: true });
    const unitPath = join(homeL, '.config', 'systemd', 'user', svcPaths.systemdUnitName);
    const origUnit = `[Service]\nExecStart=/opt/old/node /opt/old/index.js start --foreground\nKillMode=control-group\n`;
    writeFileSync(unitPath, origUnit);

    const build120 = makeTempDir('imcodes-rt-f3r3-build-');
    const feed120 = makeTempDir('imcodes-rt-f3r3-feed-');
    await buildRuntimeFeedArtifact(build120, '1.2.0', { archiveOut: { dir: feed120 } });

    const failBlocked = await upgradeBundledDaemonRuntime({
      platform: 'linux',
      arch: process.arch,
      currentVersion: '1.1.0',
      execPath: curLayout.nodePath,
      entryScriptPath: curLayout.entryPath,
      userHome: homeL,
      env: { HOME: homeL, IMCODES_HOME: stateL, PATH: process.env.PATH ?? '' },
      runtimeRootOverride: runtimeL,
      source: { kind: 'local', dir: feed120 },
      detachedHandoff: true,
      wasRunning: true,
      switchRunnerHostExecutor: async () => {
        throw new Error('systemd_dbus_unavailable');
      },
    });
    expect(failBlocked).toMatchObject({ status: 'blocked', reason: 'isolated_handoff_unavailable' });
    expect(realpathSync(join(runtimeL, 'current'))).toBe(realpathSync(rel110));
    expect(readFileSync(unitPath, 'utf8')).toBe(origUnit);
    expect(existsSync(join(runtimeL, 'releases', '1.2.0'))).toBe(false);
    expect(existsSync(join(stateL, DAEMON_RUNTIME_LOCK_DIR_NAME))).toBe(false);

    const capturedSystemdCalls: Array<{ file: string; args: string[] }> = [];
    const okDispatch = await upgradeBundledDaemonRuntime({
      platform: 'linux',
      arch: process.arch,
      currentVersion: '1.1.0',
      execPath: curLayout.nodePath,
      entryScriptPath: curLayout.entryPath,
      userHome: homeL,
      env: { HOME: homeL, IMCODES_HOME: stateL, PATH: process.env.PATH ?? '' },
      runtimeRootOverride: runtimeL,
      source: { kind: 'local', dir: feed120 },
      detachedHandoff: true,
      wasRunning: true,
      switchRunnerHostExecutor: async (file, args) => {
        capturedSystemdCalls.push({ file, args });
        return { stdout: '', stderr: '' };
      },
    });
    expect(okDispatch).toMatchObject({
      status: 'upgraded',
      detachedIsolationMode: 'linux_systemd_run',
    });
    expect(capturedSystemdCalls).toHaveLength(1);
    expect(capturedSystemdCalls[0]!.file).toBe('systemd-run');
    expect(capturedSystemdCalls[0]!.args).toEqual(
      expect.arrayContaining(['--user', '--collect', '--quiet', '--property=Type=exec', `--setenv=IMCODES_HOME=${resolve(stateL)}`]),
    );
    releaseRuntimeUpgradeLock(stateL, undefined as unknown as string);
    rmSync(join(stateL, DAEMON_RUNTIME_LOCK_DIR_NAME), { recursive: true, force: true });

    // 2. Windows Task Scheduler XML (>261-char paths, no BootTrigger, InteractiveToken, /Create + /Run, cleanup on /Run fail)
    const winRoot = makeTempDir('imcodes-rt-f3r3-win-');
    const longNested = join(winRoot, 'very-long-segment-alpha-0123456789', 'very-long-segment-beta-0123456789', 'very-long-segment-gamma-0123456789', 'very-long-segment-delta-0123456789', 'very-long-segment-epsilon-0123456789');
    mkdirSync(longNested, { recursive: true });
    const winRt = join(winRoot, 'rt');
    const win110 = join(winRt, 'releases', '1.1.0');
    const win120 = join(winRt, 'releases', '1.2.0');
    writeRunnableTree(win110, '1.1.0');
    writeRunnableTree(win120, '1.2.0');
    switchDaemonRuntimeCurrentPointer(winRt, win110, 'linux');
    const winState = join(winRoot, 'state');
    mkdirSync(winState, { recursive: true });

    const winCalls: Array<{ file: string; args: string[]; xmlText?: string }> = [];
    const winOk = await launchDetachedDaemonRuntimeSwitchRunner({
      scriptDir: longNested,
      platform: 'win32',
      runtimeRoot: winRt,
      stagedReleaseDir: win120,
      previousTarget: win110,
      targetVersion: '1.2.0',
      stateDir: winState,
      homeDir: winRoot,
      env: { USERNAME: 'ciuser', USERDOMAIN: 'WINBOX' },
      keepTargets: [win120, win110],
      nodeExe: 'C:\\Program Files\\nodejs\\node.exe',
      hostExecutor: async (file, args) => {
        let xmlText: string | undefined;
        const xmlIdx = args.indexOf('/XML');
        if (xmlIdx >= 0 && args[xmlIdx + 1] && existsSync(args[xmlIdx + 1]!)) {
          const buf = readFileSync(args[xmlIdx + 1]!);
          expect(buf.subarray(0, 2).equals(Buffer.from([0xff, 0xfe]))).toBe(true);
          xmlText = buf.subarray(2).toString('utf16le');
        }
        winCalls.push({ file, args, xmlText });
        return { stdout: '', stderr: '' };
      },
    });
    expect(winOk.isolationMode).toBe('win32_schtasks');
    expect(winOk.scriptPath.length).toBeGreaterThan(220);
    expect(winCalls).toHaveLength(2);
    expect(winCalls[0]!.args.slice(0, 2)).toEqual(['/Create', '/TN']);
    expect(winCalls[0]!.xmlText).toContain('<Triggers />');
    expect(winCalls[0]!.xmlText).not.toContain('<BootTrigger>');
    expect(winCalls[0]!.xmlText).toContain('<UserId>WINBOX\\ciuser</UserId>');
    expect(winCalls[0]!.xmlText).toContain('<AllowStartOnDemand>true</AllowStartOnDemand>');
    expect(winCalls[0]!.xmlText).toContain('switch-runner.mjs');
    expect(winCalls[1]!.args.slice(0, 2)).toEqual(['/Run', '/TN']);

    const winCleanupCalls: string[][] = [];
    await expect(launchDetachedDaemonRuntimeSwitchRunner({
      scriptDir: makeTempDir('imcodes-rt-f3r3-win-fail-'),
      platform: 'win32',
      runtimeRoot: winRt,
      stagedReleaseDir: win120,
      previousTarget: win110,
      targetVersion: '1.2.0',
      stateDir: winState,
      homeDir: winRoot,
      env: { USERNAME: 'ciuser', USERDOMAIN: 'WINBOX' },
      keepTargets: [win120, win110],
      hostExecutor: async (_file, args) => {
        winCleanupCalls.push(args);
        if (args[0] === '/Run') throw new Error('task_run_denied');
        return { stdout: '', stderr: '' };
      },
    })).rejects.toThrow('daemon_runtime_isolated_handoff_unavailable:win32_schtasks_run');
    expect(winCleanupCalls.map((a) => a[0])).toEqual(['/Create', '/Run', '/Delete']);

    // 3. macOS LaunchAgent isolation: bootstrap fails closed before touching current/plist
    const macRoot = makeTempDir('imcodes-rt-f3r3-mac-');
    const macHome = join(macRoot, 'home');
    const macState = join(macRoot, 'state');
    const macSvc = resolvePosixDaemonServicePaths({ HOME: macHome, IMCODES_HOME: macState });
    mkdirSync(join(macHome, 'Library', 'LaunchAgents'), { recursive: true });
    const macPlist = join(macHome, 'Library', 'LaunchAgents', `${macSvc.launchAgentLabel}.plist`);
    writeFileSync(macPlist, '<plist><dict><key>Label</key><string>x</string></dict></plist>');
    const macRt = join(macRoot, 'rt');
    const mac110 = join(macRt, 'releases', '1.1.0');
    const mac120 = join(macRt, 'releases', '1.2.0');
    writeRunnableTree(mac110, '1.1.0');
    writeRunnableTree(mac120, '1.2.0');
    switchDaemonRuntimeCurrentPointer(macRt, mac110, 'darwin');

    const macCalls: string[][] = [];
    await expect(launchDetachedDaemonRuntimeSwitchRunner({
      platform: 'darwin',
      runtimeRoot: macRt,
      stagedReleaseDir: mac120,
      previousTarget: mac110,
      targetVersion: '1.2.0',
      stateDir: macState,
      homeDir: macHome,
      env: { HOME: macHome, IMCODES_HOME: macState },
      keepTargets: [mac120, mac110],
      hostExecutor: async (_file, args) => {
        macCalls.push(args);
        if (args[0] === 'bootstrap') throw new Error('bootstrap_failed_5');
        return { stdout: '', stderr: '' };
      },
    })).rejects.toThrow('daemon_runtime_isolated_handoff_unavailable:darwin_launchd');
    expect(macCalls.map((a) => a[0])).toEqual(['bootstrap', 'bootout']);

    // Pure helpers sanity check
    expect(buildLinuxSystemdRunSwitchArgs({
      unitName: 'imcodes-rt-switch-test',
      nodeExe: '/usr/bin/node',
      scriptPath: '/tmp/switch-runner.mjs',
      configPath: '/tmp/runtime-upgrade.json',
      envOverrides: { IMCODES_HOME: '/tmp/state dir' },
    })).toEqual([
      '--user',
      '--unit=imcodes-rt-switch-test',
      '--collect',
      '--quiet',
      '--property=Type=exec',
      '--property=KillMode=process',
      '--setenv=IMCODES_HOME=/tmp/state dir',
      '/usr/bin/node',
      '/tmp/switch-runner.mjs',
      '/tmp/runtime-upgrade.json',
    ]);
    const samplePlist = buildMacosTransientLaunchAgentPlist({
      label: 'imcodes.runtime-switch.1',
      nodeExe: '/usr/local/bin/node',
      scriptPath: '/tmp/switch-runner.mjs',
      configPath: '/tmp/runtime-upgrade.json',
      logFile: '/tmp/runtime-upgrade.log',
      envOverrides: { IMCODES_HOME: '/tmp/mac-state' },
    });
    expect(samplePlist).toContain('<key>RunAtLoad</key>');
    expect(samplePlist).toContain('<key>AbandonProcessGroup</key>');
    expect(samplePlist).toContain('<key>IMCODES_HOME</key>');
    expect(buildWindowsSwitchRunnerTaskXml({
      nodeExe: 'C:\\node.exe',
      scriptPath: 'C:\\s\\switch-runner.mjs',
      configPath: 'C:\\s\\runtime-upgrade.json',
    })).toContain('<Actions Context="Interactive">');
  });

  it('[F3-R3] causal spawn-chain isolation: runner spawned from old daemon survives kill-domain teardown for both good upgrade and bad-target rollback', async () => {
    const waitUntil = async (pred: () => boolean, timeoutMs = 15_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (!pred()) {
        if (Date.now() > deadline) throw new Error('waitUntil_timeout');
        await new Promise((r) => setTimeout(r, 40));
      }
    };

    let systemdUserAvailable = false;
    if (process.platform === 'linux') {
      try {
        execFileSync('systemctl', ['--user', 'status'], { stdio: 'ignore', timeout: 3_000 });
        systemdUserAvailable = true;
      } catch {
        systemdUserAvailable = false;
      }
    }

    // 1. Counterexample: naive child spawned in old daemon's own process group/kill-domain is KILLED by kill -9 -<oldPid> before writing result!
    const rootCe = makeTempDir('imcodes-rt-f3r3-ce-');
    const ceDoneMarker = join(rootCe, 'ce-completed.txt');
    const ceRunnerKilled = join(rootCe, 'ce-runner-started.txt');
    const ceOldDaemon = spawn(
      process.execPath,
      [
        '-e',
        `
          const { spawn } = require('node:child_process');
          // Naive in-group child (simulating direct child / cgroup-bound runner without OS host isolation):
          spawn(process.execPath, ['-e', 'const fs = require("node:fs"); const tmp = process.argv[1] + ".tmp"; fs.writeFileSync(tmp, String(process.pid)); fs.renameSync(tmp, process.argv[1]); setTimeout(() => { require("node:fs").writeFileSync(process.argv[2], "done"); }, 4000);', process.argv[1], process.argv[2]], { stdio: 'ignore' });
          setInterval(() => {}, 1000);
        `,
        ceRunnerKilled,
        ceDoneMarker,
      ],
      { detached: true, stdio: 'ignore' },
    );
    ceOldDaemon.unref();
    await waitUntil(() => existsSync(ceRunnerKilled));
    const ceRunnerPid = Number(readFileSync(ceRunnerKilled, 'utf8').trim());
    expect(ceRunnerPid).toBeGreaterThan(0);
    // Sweep old daemon's entire kill domain (pgroup)
    try { process.kill(-ceOldDaemon.pid!, 'SIGKILL'); } catch {}
    await new Promise((r) => setTimeout(r, 250));
    expect(() => process.kill(ceRunnerPid, 0)).toThrow();
    expect(existsSync(ceDoneMarker)).toBe(false);

    // 2. Causal isolated switch (good target 1.2.0 and bad target rollback):
    // oldDaemon calls REAL launchDetachedDaemonRuntimeSwitchRunner inside its own kill-domain,
    // restartCommand sends SIGKILL to -<oldDaemonPid> (sweeping oldDaemon's entire kill-domain!),
    // yet isolated switch-runner SURVIVES and completes!
    const runCausalScenario = async (opts: { badTarget: boolean }) => {
      const root = makeTempDir(opts.badTarget ? 'imcodes-rt-f3r3-causal-bad-' : 'imcodes-rt-f3r3-causal-good-');
      const stateDir = join(root, 'state');
      mkdirSync(stateDir, { recursive: true });
      const runtimeRoot = join(root, 'daemon-runtime');
      const rel110 = join(runtimeRoot, 'releases', '1.1.0');
      const rel120 = join(runtimeRoot, 'releases', '1.2.0');
      const lay110 = writeRunnableTree(rel110, '1.1.0');
      writeRunnableTree(rel120, '1.2.0');
      switchDaemonRuntimeCurrentPointer(runtimeRoot, rel110, hostPlatform);

      const lockHandle = acquireRuntimeUpgradeLock(stateDir, { mode: 'detached_handoff_pending' });
      transferRuntimeUpgradeLock(stateDir, lockHandle.ownerToken, { mode: 'detached_handoff_pending', targetVersion: '1.2.0' });

      const killDomainSweptMarker = join(root, 'kill-domain-swept.txt');
      const restartWrapper = join(root, 'causal-restart.mjs');
      const oldPidFile = join(root, 'old-daemon.pid');
      const launchedOutFile = join(root, 'launched-result.json');
      writeFileSync(
        restartWrapper,
        `
          import { appendFileSync, existsSync, readFileSync, realpathSync } from 'node:fs';
          import { spawn } from 'node:child_process';
          import { join } from 'node:path';
          const runtimeRoot = ${JSON.stringify(runtimeRoot)};
          const stateDir = ${JSON.stringify(stateDir)};
          const oldPid = Number(readFileSync(${JSON.stringify(oldPidFile)}, 'utf8').trim());
          const launchedOutFile = ${JSON.stringify(launchedOutFile)};
          const deadline = Date.now() + 5000;
          while (!existsSync(launchedOutFile) && Date.now() < deadline) {
            try {
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
            } catch {
              const end = Date.now() + 20;
              while (Date.now() < end) {}
            }
          }
          // Sweep old daemon's entire process group (kill domain)!
          try { process.kill(-oldPid, 'SIGKILL'); } catch {}
          appendFileSync(${JSON.stringify(killDomainSweptMarker)}, 'swept\\n');

          const target = realpathSync(join(runtimeRoot, 'current'));
          const isTarget120 = target === realpathSync(${JSON.stringify(rel120)});
          const startVer = isTarget120 && ${opts.badTarget ? 'true' : 'false'} ? '1.1.0' : (isTarget120 ? '1.2.0' : '1.1.0');
          const childScript = [
            "const { writeFileSync, mkdirSync } = require('node:fs');",
            "const { join } = require('node:path');",
            "const dir = process.argv[1];",
            "const ver = process.argv[2];",
            "mkdirSync(dir, { recursive: true });",
            "const now = Date.now();",
            "import(" + ${JSON.stringify(JSON.stringify(LOCK_IDENTITY_MODULE_URL))} + ").then(({ probeProcessStartToken }) => {",
            "  const startToken = probeProcessStartToken(process.pid);",
            "  if (!startToken) throw new Error('probeProcessStartToken_failed');",
            "  writeFileSync(join(dir, 'daemon.pid'), String(process.pid) + String.fromCharCode(10));",
            "  writeFileSync(join(dir, 'daemon-runtime.json'), JSON.stringify({ pid: process.pid, version: ver, startedAt: now, socketPath: join(dir, 'daemon.sock') }));",
            "  writeFileSync(join(dir, 'daemon.lock.json'), JSON.stringify({ version: 1, pid: process.pid, startToken, acquiredAt: now, socketPath: join(dir, 'daemon.sock'), sessionIds: [], residualResources: [] }));",
            "}).catch((err) => { console.error(err); process.exit(1); });",
            "setInterval(() => {}, 1000);",
          ].join('; ');
          const child = spawn(process.execPath, ['-e', childScript, stateDir, startVer], { detached: true, stdio: 'ignore' });
          child.unref();
        `,
      );
      const restartCmdScript = join(root, 'causal-restart.sh');
      writeFileSync(restartCmdScript, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(restartWrapper)}\n`, { mode: 0o755 });

      const daemonModuleUrl = new URL('../../src/daemon/daemon-runtime-upgrade.ts', import.meta.url).href;

      const oldDaemonScript = `
        import { writeFileSync, renameSync } from 'node:fs';
        import { join } from 'node:path';
        import { spawn } from 'node:child_process';
        import { probeProcessStartToken } from ${JSON.stringify(LOCK_IDENTITY_MODULE_URL)};
        const stateDir = ${JSON.stringify(stateDir)};
        const startToken = probeProcessStartToken(process.pid);
        if (!startToken) throw new Error('probeProcessStartToken_failed');
        const now = Date.now();
        writeFileSync(${JSON.stringify(oldPidFile)}, String(process.pid));
        writeFileSync(join(stateDir, 'daemon.pid'), process.pid + '\\n');
        writeFileSync(join(stateDir, 'daemon-runtime.json'), JSON.stringify({ pid: process.pid, version: '1.1.0', startedAt: now, socketPath: join(stateDir, 'daemon.sock') }));
        writeFileSync(join(stateDir, 'daemon.lock.json'), JSON.stringify({ version: 1, pid: process.pid, startToken, acquiredAt: now, socketPath: join(stateDir, 'daemon.sock'), sessionIds: [], residualResources: [] }));

        const mod = await import(${JSON.stringify(daemonModuleUrl)});
        const useSystemd = ${systemdUserAvailable ? 'true' : 'false'};
        const launched = await mod.launchDetachedDaemonRuntimeSwitchRunner({
          platform: ${JSON.stringify(hostPlatform)},
          runtimeRoot: ${JSON.stringify(runtimeRoot)},
          stagedReleaseDir: ${JSON.stringify(rel120)},
          previousTarget: ${JSON.stringify(rel110)},
          previousVersion: '1.1.0',
          previousNodePath: ${JSON.stringify(lay110.nodePath)},
          previousEntryPath: ${JSON.stringify(lay110.entryPath)},
          wasRunning: true,
          targetVersion: '1.2.0',
          stateDir,
          homeDir: ${JSON.stringify(root)},
          env: { ...process.env, HOME: ${JSON.stringify(root)}, IMCODES_HOME: stateDir },
          keepTargets: [${JSON.stringify(rel120)}, ${JSON.stringify(rel110)}],
          lockOwnerToken: ${JSON.stringify(lockHandle.ownerToken)},
          restartCommand: ${JSON.stringify(restartCmdScript)},
          healthCheckTimeoutMs: 2000,
          settleMs: 120,
          requireIsolatedHost: useSystemd,
          ...(!useSystemd ? {
            spawnRunner: (scriptPath, args) => {
              const c = spawn(process.execPath, [scriptPath, ...args], { detached: true, stdio: 'ignore' });
              c.unref();
            },
          } : {}),
        });
        const launchedTmp = ${JSON.stringify(launchedOutFile)} + '.tmp';
        writeFileSync(launchedTmp, JSON.stringify(launched));
        renameSync(launchedTmp, ${JSON.stringify(launchedOutFile)});
        await new Promise(() => {});
      `;

      const oldDaemonProc = spawn(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '--eval', oldDaemonScript],
        { detached: true, stdio: 'ignore' },
      );
      oldDaemonProc.unref();
      try {
        await waitUntil(() => existsSync(launchedOutFile), 20_000);
        const launchedMeta = JSON.parse(readFileSync(launchedOutFile, 'utf8')) as {
          scriptDir: string;
          resultFile: string;
          isolationMode: string;
        };
        if (systemdUserAvailable) {
          expect(launchedMeta.isolationMode).toBe('linux_systemd_run');
        }

        const followCode = await followDetachedDaemonRuntimeSwitch(
          {
            scriptDir: launchedMeta.scriptDir,
            targetVersion: '1.2.0',
            runtimeRoot,
            writableRootKind: 'in_place',
          },
          { pollMs: 50, followLimitMs: 20_000, write: () => {} },
        );

        // Old daemon MUST have been killed by its own restartCommand kill-domain sweep
        expect(() => process.kill(oldDaemonProc.pid!, 0)).toThrow();
        expect(existsSync(killDomainSweptMarker)).toBe(true);
        // Runtime upgrade lock MUST be released by surviving switch-runner
        expect(existsSync(join(stateDir, DAEMON_RUNTIME_LOCK_DIR_NAME))).toBe(false);

        const finalIdentity = readVerifiedDaemonIdentity(stateDir, hostPlatform);
        expect(finalIdentity).toBeTruthy();

        if (opts.badTarget) {
          expect(followCode).toBe(1);
          expect(realpathSync(join(runtimeRoot, 'current'))).toBe(realpathSync(rel110));
          expect(finalIdentity!.version).toBe('1.1.0');
          const swState = JSON.parse(readFileSync(join(runtimeRoot, DAEMON_RUNTIME_SWITCH_STATE_FILE), 'utf8'));
          expect(swState.phase).toBe('rolled_back');
        } else {
          expect(followCode).toBe(0);
          expect(realpathSync(join(runtimeRoot, 'current'))).toBe(realpathSync(rel120));
          expect(finalIdentity!.version).toBe('1.2.0');
          expect(existsSync(join(stateDir, UPGRADE_COOLDOWN_SENTINEL_FILE))).toBe(true);
        }
        try { process.kill(finalIdentity!.pid, 'SIGKILL'); } catch {}
      } finally {
        try { process.kill(-oldDaemonProc.pid!, 'SIGKILL'); } catch {}
        try {
          const leftover = Number(readFileSync(join(stateDir, 'daemon.pid'), 'utf8').trim());
          if (leftover > 0) process.kill(leftover, 'SIGKILL');
        } catch {}
      }
    };

    await runCausalScenario({ badTarget: false });
    await runCausalScenario({ badTarget: true });
  }, 60_000);

  it('[F3-R4] handoff fault matrix: definite refusal fences zombie runner; uncertain/claimed dispatch preserves stage, lock, OS job, blocks concurrent retries, and follows delayed completion/rollback', async () => {
    const buildCustomDaemonFeed = async (opts: { version: string; runtimeReportedVersion: string; os?: LiveTestPlatform }) => {
      const os = opts.os ?? 'linux';
      const root = makeTempDir(`imcodes-rt-f3r4-feed-${opts.version}-`);
      const layout110 = join(root, 'rt', 'releases', '1.1.0');
      const feedSrc = join(root, 'feed-src');
      const artDir = join(root, 'artifacts');
      mkdirSync(artDir, { recursive: true });
      const lay110 = writeRunnableTree(layout110, '1.1.0');
      writeRunnableTree(feedSrc, opts.version);
      // Real CommonJS daemon entrypoint that prints runtimeReportedVersion on --version OR writes real daemon.lock.json + daemon-runtime.json when started
      const daemonJs = [
        `if (process.argv.includes('--version')) { console.log(${JSON.stringify(opts.version)}); process.exit(0); }`,
        `const { mkdirSync, writeFileSync } = require('node:fs');`,
        `const { join } = require('node:path');`,
        `const dir = process.env.IMCODES_HOME;`,
        `if (!dir) process.exit(2);`,
        `mkdirSync(dir, { recursive: true });`,
        `const now = Date.now();`,
        `(async () => {`,
        `  const { probeProcessStartToken } = await import(${JSON.stringify(LOCK_IDENTITY_MODULE_URL)});`,
        `  const startToken = probeProcessStartToken(process.pid);`,
        `  if (!startToken) throw new Error('probeProcessStartToken_failed');`,
        `  writeFileSync(join(dir, 'daemon.pid'), String(process.pid) + '\\n');`,
        `  writeFileSync(join(dir, 'daemon-runtime.json'), JSON.stringify({ pid: process.pid, version: ${JSON.stringify(opts.runtimeReportedVersion)}, startedAt: now, socketPath: join(dir, 'daemon.sock') }));`,
        `  writeFileSync(join(dir, 'daemon.lock.json'), JSON.stringify({ version: 1, pid: process.pid, startToken, acquiredAt: now, socketPath: join(dir, 'daemon.sock'), sessionIds: [], residualResources: [] }));`,
        `})().catch((err) => { console.error(err); process.exit(1); });`,
        `setInterval(() => {}, 1000);`,
      ].join('\n');
      writeFileSync(join(feedSrc, 'package', 'dist', 'src', 'index.js'), daemonJs);
      // Same foreground daemon script inside 1.1.0 for clean rollback restart verification
      writeFileSync(
        lay110.entryPath,
        daemonJs
          .replace(JSON.stringify(opts.version), JSON.stringify('1.1.0'))
          .replace(JSON.stringify(opts.runtimeReportedVersion), JSON.stringify('1.1.0')),
      );

      const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
      const target = `${os}-${arch}` as const;
      const archiveName = `daemon-runtime-${target}.tar.gz`;
      const archivePath = join(artDir, archiveName);
      execFileSync('tar', ['-czf', archivePath, '-C', feedSrc, '.'], { stdio: 'pipe' });
      const built = await createDaemonRuntimeManifest({
        bundleRoot: feedSrc,
        archivePath,
        os,
        arch,
        nodeVersion: 'v22.11.0',
        nodeProvider: 'official-node',
        nodeArchive: `node-v22.11.0-${os}-${arch}.tar.gz`,
        nodeArchiveSha256: 'a'.repeat(64),
        buildCommit: 'abcdef123456',
        buildVersion: opts.version,
      });
      const manifestPath = join(artDir, daemonRuntimeManifestFilename(target));
      writeFileSync(manifestPath, Buffer.from(JSON.stringify(built.manifest, null, 2), 'utf8'));
      const archiveBytes = readFileSync(archivePath);
      const rmObj = {
        schemaVersion: 1,
        releaseVersion: opts.version,
        gitSha: 'abcdef123456',
        generatedAt: new Date().toISOString(),
        targets: {
          [target]: {
            target,
            os,
            arch,
            components: {
              'imcodes-node': { component: 'imcodes-node', version: opts.version, fileName: `imcodes-node-${os}`, sha256: '1'.repeat(64), sizeBytes: 1, compat: { os, arch } },
              'remote-desktop': { component: 'remote-desktop', version: opts.version, fileName: 'rd', sha256: '2'.repeat(64), sizeBytes: 1, compat: { os, arch, protocolVersion: 2 } },
              'open-computer-use': { component: 'open-computer-use', version: opts.version, fileName: 'ocu', sha256: '3'.repeat(64), sizeBytes: 1, compat: { os, arch } },
              'daemon-runtime': { component: 'daemon-runtime', version: opts.version, fileName: archiveName, sha256: sha256(archiveBytes), sizeBytes: archiveBytes.length, compat: { os, arch, nodeVersion: process.version } },
            },
          },
        },
      };
      writeFileSync(join(artDir, desktopReleaseTargetManifestFilename(target)), Buffer.from(JSON.stringify(rmObj, null, 2), 'utf8'));
      return { root, rtRoot: join(root, 'rt'), layout110, lay110, artDir };
    };

    // 1. Definite refusal + zombie runner fence: late runner sees handoff cancelled & does NOT mutate current
    const defFixture = await buildCustomDaemonFeed({ version: '1.2.0', runtimeReportedVersion: '1.2.0' });
    const defHome = join(defFixture.root, 'home');
    const defState = join(defFixture.root, 'state');
    mkdirSync(defHome, { recursive: true });
    mkdirSync(defState, { recursive: true });
    switchDaemonRuntimeCurrentPointer(defFixture.rtRoot, defFixture.layout110, 'linux');

    let cancelledArgs: string[] = [];
    const defBlocked = await upgradeBundledDaemonRuntime({
      platform: 'linux',
      currentVersion: '1.1.0',
      targetVersion: '1.2.0',
      execPath: defFixture.lay110.nodePath,
      entryScriptPath: defFixture.lay110.entryPath,
      userHome: defHome,
      env: { ...process.env, HOME: defHome, IMCODES_HOME: defState },
      source: { kind: 'local', dir: defFixture.artDir },
      detachedHandoff: true,
      requireIsolatedHost: true,
      wasRunning: false,
      switchRunnerHostExecutor: async (_file, args) => {
        cancelledArgs = args;
        throw new Error('Failed to connect to bus: No medium found');
      },
    });
    expect(defBlocked.status).toBe('blocked');
    if (defBlocked.status === 'blocked') {
      expect(defBlocked.reason).toBe('isolated_handoff_unavailable');
    }
    expect(existsSync(join(defFixture.rtRoot, 'releases', '1.2.0'))).toBe(false);
    expect(realpathSync(join(defFixture.rtRoot, 'current'))).toBe(realpathSync(defFixture.layout110));
    expect(existsSync(join(defState, DAEMON_RUNTIME_LOCK_DIR_NAME))).toBe(false);

    // Late zombie attempt to run cancelled switch-runner MUST abort before touching current
    const cancelledConfigPath = cancelledArgs[cancelledArgs.length - 1]!;
    const cancelledScriptPath = cancelledArgs[cancelledArgs.length - 2]!;
    const cancelledCfg = JSON.parse(readFileSync(cancelledConfigPath, 'utf8')) as { handoffDecisionFile: string };
    expect(readHandoffDecisionRecord(cancelledCfg.handoffDecisionFile)?.decision).toBe('cancelled');
    expect(() => execFileSync(process.execPath, [cancelledScriptPath, cancelledConfigPath], { stdio: 'pipe' })).toThrow();
    expect(realpathSync(join(defFixture.rtRoot, 'current'))).toBe(realpathSync(defFixture.layout110));

    // Windows/macOS uncertain dispatch MUST NOT delete transient registration/files (/Delete or bootout)
    const winUncertainRoot = makeTempDir('imcodes-rt-f3r4-win-unc-');
    const winUncRt = join(winUncertainRoot, 'rt');
    const winUnc110 = join(winUncRt, 'releases', '1.1.0');
    const winUnc120 = join(winUncRt, 'releases', '1.2.0');
    writeRunnableTree(winUnc110, '1.1.0');
    writeRunnableTree(winUnc120, '1.2.0');
    switchDaemonRuntimeCurrentPointer(winUncRt, winUnc110, 'win32');
    const winUncOps: string[] = [];
    await expect(launchDetachedDaemonRuntimeSwitchRunner({
      platform: 'win32',
      runtimeRoot: winUncRt,
      stagedReleaseDir: winUnc120,
      previousTarget: winUnc110,
      targetVersion: '1.2.0',
      stateDir: join(winUncertainRoot, 'state'),
      homeDir: winUncertainRoot,
      env: { USERNAME: 'u', USERDOMAIN: 'D' },
      keepTargets: [winUnc120, winUnc110],
      hostExecutor: async (_file, args) => {
        winUncOps.push(args[0]!);
        if (args[0] === '/Run') {
          throw Object.assign(new Error('exec helper stopped (SIGTERM) while running schtasks'), { code: 'EXEC_HELPER_CRASHED' });
        }
        return { stdout: '', stderr: '' };
      },
    })).rejects.toThrow('daemon_runtime_isolated_handoff_uncertain:win32_schtasks_run:uncertain:EXEC_HELPER_CRASHED');
    expect(winUncOps).toEqual(['/Create', '/Run']);

    const macUncRoot = makeTempDir('imcodes-rt-f3r4-mac-unc-');
    const macUncSvc = resolvePosixDaemonServicePaths({ HOME: macUncRoot, IMCODES_HOME: join(macUncRoot, 'state') });
    mkdirSync(join(macUncRoot, 'Library', 'LaunchAgents'), { recursive: true });
    writeFileSync(join(macUncRoot, 'Library', 'LaunchAgents', `${macUncSvc.launchAgentLabel}.plist`), '<plist><dict/></plist>');
    const macUncRt = join(macUncRoot, 'rt');
    const macUnc110 = join(macUncRt, 'releases', '1.1.0');
    const macUnc120 = join(macUncRt, 'releases', '1.2.0');
    writeRunnableTree(macUnc110, '1.1.0');
    writeRunnableTree(macUnc120, '1.2.0');
    switchDaemonRuntimeCurrentPointer(macUncRt, macUnc110, 'darwin');
    const macUncOps: string[] = [];
    await expect(launchDetachedDaemonRuntimeSwitchRunner({
      platform: 'darwin',
      runtimeRoot: macUncRt,
      stagedReleaseDir: macUnc120,
      previousTarget: macUnc110,
      targetVersion: '1.2.0',
      stateDir: join(macUncRoot, 'state'),
      homeDir: macUncRoot,
      env: { HOME: macUncRoot, IMCODES_HOME: join(macUncRoot, 'state') },
      keepTargets: [macUnc120, macUnc110],
      hostExecutor: async (_file, args) => {
        macUncOps.push(args[0]!);
        throw Object.assign(new Error('exec helper did not answer launchctl in time'), { code: 'EXEC_HELPER_UNRESPONSIVE' });
      },
    })).rejects.toThrow('daemon_runtime_isolated_handoff_uncertain:darwin_launchd:uncertain:EXEC_HELPER_UNRESPONSIVE');
    expect(macUncOps).toEqual(['bootstrap']);

    // 2. Counterexample reproduction: runner already claimed & switched current -> 1.2.0 before EXEC_HELPER_CRASHED
    const claimedFix = await buildCustomDaemonFeed({ version: '1.2.0', runtimeReportedVersion: '1.2.0' });
    const claimedHome = join(claimedFix.root, 'home');
    const claimedState = join(claimedFix.root, 'state');
    mkdirSync(claimedHome, { recursive: true });
    mkdirSync(claimedState, { recursive: true });
    switchDaemonRuntimeCurrentPointer(claimedFix.rtRoot, claimedFix.layout110, 'linux');

    const claimedRes = await upgradeBundledDaemonRuntime({
      platform: 'linux',
      currentVersion: '1.1.0',
      targetVersion: '1.2.0',
      execPath: claimedFix.lay110.nodePath,
      entryScriptPath: claimedFix.lay110.entryPath,
      userHome: claimedHome,
      env: { ...process.env, HOME: claimedHome, IMCODES_HOME: claimedState },
      source: { kind: 'local', dir: claimedFix.artDir },
      detachedHandoff: true,
      requireIsolatedHost: true,
      wasRunning: false,
      switchRunnerHostExecutor: async (_file, args) => {
        const cfgPath = args[args.length - 1]!;
        const cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as {
          lockOwnerToken: string;
          handoffRunnerId: string;
          handoffDecisionFile: string;
          stagedReleaseDir: string;
          runtimeRoot: string;
        };
        claimHandoffRuntimeUpgradeLock(claimedState, cfg.lockOwnerToken, {
          mode: 'detached_runner',
          expectedRunnerId: cfg.handoffRunnerId,
          handoffDecisionFile: cfg.handoffDecisionFile,
        });
        switchDaemonRuntimeCurrentPointer(cfg.runtimeRoot, cfg.stagedReleaseDir, 'linux');
        throw Object.assign(new Error('exec helper stopped (crash) while running systemd-run'), {
          code: 'EXEC_HELPER_CRASHED',
        });
      },
    });
    expect(claimedRes.status).toBe('handoff_uncertain');
    if (claimedRes.status === 'handoff_uncertain') {
      expect(claimedRes.handoffState).toBe('claimed');
      expect(claimedRes.errorCode).toBe('EXEC_HELPER_CRASHED');
      expect(claimedRes.dispatchStage).toBe('linux_systemd_run');
    }
    const rel120Claimed = join(claimedFix.rtRoot, 'releases', '1.2.0');
    expect(existsSync(rel120Claimed)).toBe(true);
    expect(existsSync(join(claimedFix.rtRoot, 'current'))).toBe(true);
    expect(realpathSync(join(claimedFix.rtRoot, 'current'))).toBe(realpathSync(rel120Claimed));
    const claimedOwner = readRuntimeUpgradeLockOwner(claimedState);
    expect(claimedOwner?.holder).toBe('detached_runner');
    expect(claimedOwner?.handoffState).toBe('claimed');
    // Parent release MUST fail closed against runner-owned lock!
    expect(releaseRuntimeUpgradeLock(claimedState, claimedOwner!.ownerToken, { expectedHolder: 'parent' })).toBe(false);
    expect(readRuntimeUpgradeLockOwner(claimedState)?.ownerToken).toBe(claimedOwner!.ownerToken);
    expect(releaseRuntimeUpgradeLock(claimedState, claimedOwner!.ownerToken, { expectedHolder: 'detached_runner', expectedPid: process.pid })).toBe(true);

    // 3. Delayed runner start after dispatch timeout/crash + concurrent retry blocked (both good upgrade and bad-target rollback)
    const runDelayedScenario = async (opts: { badTarget: boolean }) => {
      const fix = await buildCustomDaemonFeed({
        version: '1.2.0',
        runtimeReportedVersion: opts.badTarget ? '1.1.0' : '1.2.0',
        os: hostPlatform,
      });
      const home = join(fix.root, 'home');
      const state = join(fix.root, 'state');
      mkdirSync(home, { recursive: true });
      mkdirSync(state, { recursive: true });
      switchDaemonRuntimeCurrentPointer(fix.rtRoot, fix.layout110, hostPlatform);

      // Start an old verified foreground daemon (so rollback & good upgrade test real daemon liveness)
      const oldProc = spawn(fix.lay110.nodePath, [fix.lay110.entryPath], {
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, HOME: home, IMCODES_HOME: state },
      });
      oldProc.unref();
      const deadline = Date.now() + 10_000;
      while (!readVerifiedDaemonIdentity(state, hostPlatform) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(readVerifiedDaemonIdentity(state, hostPlatform)?.version).toBe('1.1.0');

      const delayedTimers: Array<ReturnType<typeof setTimeout>> = [];
      try {
        const res = await upgradeBundledDaemonRuntime({
          platform: hostPlatform,
          currentVersion: '1.1.0',
          targetVersion: '1.2.0',
          execPath: fix.lay110.nodePath,
          entryScriptPath: fix.lay110.entryPath,
          userHome: home,
          env: { ...process.env, HOME: home, IMCODES_HOME: state },
          source: { kind: 'local', dir: fix.artDir },
          detachedHandoff: true,
          requireIsolatedHost: true,
          wasRunning: true,
          healthCheckTimeoutMs: 2_000,
          settleMs: 120,
          switchRunnerHostExecutor: async (file, args) => {
            let scriptPath: string;
            let cfgPath: string;
            if (file === 'launchctl') {
              const plistXml = readFileSync(args[args.length - 1]!, 'utf8');
              const progMatch = plistXml.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/);
              const items = progMatch ? [...progMatch[1]!.matchAll(/<string>([^<]+)<\/string>/g)].map((m) => m[1]!) : [];
              scriptPath = items[1]!;
              cfgPath = items[2]!;
            } else {
              cfgPath = args[args.length - 1]!;
              scriptPath = args[args.length - 2]!;
            }
            // OS accepted the job and starts it 200ms later, after caller times out / helper crashes
            const t = setTimeout(() => {
              const c = spawn(process.execPath, [scriptPath, cfgPath], { detached: true, stdio: 'ignore' });
              c.unref();
            }, 200);
            delayedTimers.push(t);
            throw Object.assign(new Error('Command timed out after 15000ms'), { code: 'ETIMEDOUT', killed: true });
          },
        });

        expect(res.status).toBe('handoff_uncertain');
        if (res.status !== 'handoff_uncertain') throw new Error('expected_handoff_uncertain');
        expect(res.handoffState).toBe('uncertain');
        expect(res.errorCode).toBe('ETIMEDOUT');
        expect(existsSync(res.releaseDir)).toBe(true);
        expect(readRuntimeUpgradeLockOwner(state)?.handoffState).toBe('uncertain');

        // Retry while outcome is uncertain MUST fail closed on single-flight lock and NOT touch releaseDir/current
        await expect(upgradeBundledDaemonRuntime({
          platform: hostPlatform,
          currentVersion: '1.1.0',
          targetVersion: '1.2.0',
          execPath: fix.lay110.nodePath,
          entryScriptPath: fix.lay110.entryPath,
          userHome: home,
          env: { ...process.env, HOME: home, IMCODES_HOME: state },
          source: { kind: 'local', dir: fix.artDir },
          detachedHandoff: true,
          requireIsolatedHost: true,
        })).rejects.toThrow('daemon_runtime_upgrade_in_progress:');
        expect(existsSync(res.releaseDir)).toBe(true);

        const exitCode = await followDetachedDaemonRuntimeSwitch(
          {
            scriptDir: res.detachedScriptDir,
            targetVersion: res.targetVersion,
            runtimeRoot: res.runtimeRoot,
            writableRootKind: res.writableRootKind,
            handoffUncertain: true,
          },
          { pollMs: 50, followLimitMs: 15_000, write: () => {} },
        );

        expect(existsSync(join(state, DAEMON_RUNTIME_LOCK_DIR_NAME))).toBe(false);
        const postIdentity = readVerifiedDaemonIdentity(state, hostPlatform);
        expect(postIdentity).toBeTruthy();
        if (opts.badTarget) {
          expect(exitCode).toBe(1);
          expect(realpathSync(join(fix.rtRoot, 'current'))).toBe(realpathSync(fix.layout110));
          expect(postIdentity!.version).toBe('1.1.0');
        } else {
          expect(exitCode).toBe(0);
          expect(realpathSync(join(fix.rtRoot, 'current'))).toBe(realpathSync(res.releaseDir));
          expect(postIdentity!.version).toBe('1.2.0');
        }
        try { process.kill(postIdentity!.pid, 'SIGKILL'); } catch {}
      } finally {
        for (const t of delayedTimers) clearTimeout(t);
        try { process.kill(oldProc.pid!, 'SIGKILL'); } catch {}
        try {
          const leftPid = Number(readFileSync(join(state, 'daemon.pid'), 'utf8').trim());
          if (leftPid > 0) process.kill(leftPid, 'SIGKILL');
        } catch {}
      }
    };

    await runDelayedScenario({ badTarget: false });
    await runDelayedScenario({ badTarget: true });
  }, 60_000);

  it('releases daemon-runtime-upgrade.lock.d when runDetachedSwitchTransaction acquires lock directly without handoff token', () => {
    const root = mkdtempSync(join(tmpdir(), 'imcodes-rt-direct-lock-'));
    tempDirs.push(root);
    const state = join(root, 'state');
    const rtRoot = join(root, 'runtime');
    const rel1 = join(rtRoot, 'releases', '1.0.0');
    const rel2 = join(rtRoot, 'releases', '1.1.0');
    const rel3 = join(rtRoot, 'releases', '1.2.0');
    mkdirSync(state, { recursive: true });
    writeRunnableTree(rel1, '1.0.0');
    writeRunnableTree(rel2, '1.1.0');
    writeRunnableTree(rel3, '1.2.0');
    switchDaemonRuntimeCurrentPointer(rtRoot, rel1, process.platform);

    const resFile1 = join(root, 'switch-result-1.json');
    const ok = runDetachedSwitchTransaction({
      platform: process.platform,
      stateDir: state,
      runtimeRoot: rtRoot,
      stagedReleaseDir: rel2,
      targetVersion: '1.1.0',
      previousTarget: rel1,
      previousVersion: '1.0.0',
      wasRunning: false,
      logFile: join(root, 'switch-1.log'),
      resultFile: resFile1,
    });
    expect(ok).toBe(true);
    expect(existsSync(join(state, DAEMON_RUNTIME_LOCK_DIR_NAME))).toBe(false);
    expect(JSON.parse(readFileSync(resFile1, 'utf8')).status).toBe('ok');

    // Also verify lock release after a failed switch + rollback (rolled_back path)
    const resFile2 = join(root, 'switch-result-2.json');
    const rb = runDetachedSwitchTransaction({
      platform: process.platform,
      stateDir: state,
      runtimeRoot: rtRoot,
      stagedReleaseDir: rel3,
      targetVersion: '1.2.0',
      previousTarget: rel2,
      previousVersion: '1.1.0',
      wasRunning: false,
      restartCommand: 'false',
      rollbackRestartCommand: '',
      logFile: join(root, 'switch-2.log'),
      resultFile: resFile2,
    });
    expect(rb).toBe(false);
    expect(existsSync(join(state, DAEMON_RUNTIME_LOCK_DIR_NAME))).toBe(false);
    expect(JSON.parse(readFileSync(resFile2, 'utf8')).status).toBe('rolled_back');
  });

  it('aborts bundled detached handoff cleanly before spawn or between win32 schtasks /Create and /Run when canHandoff returns false', async () => {
    const root = makeTempDir('imcodes-rt-canhandoff-');
    const state = join(root, 'state');
    const rtRoot = join(root, 'runtime');
    const rel10 = join(rtRoot, 'releases', '1.0.0');
    const stage11 = join(root, 'stage-1.1.0');
    const feed = join(root, 'feed');
    mkdirSync(state, { recursive: true });
    writeRunnableTree(rel10, '1.0.0');
    switchDaemonRuntimeCurrentPointer(rtRoot, rel10, hostPlatform);

    const art = await buildRuntimeFeedArtifact(stage11, '1.1.0', {
      os: hostPlatform,
      includeFilesDoc: true,
      archiveOut: { dir: feed, includeReleaseManifest: true },
    });
    const rmSha = sha256(art.releaseManifestBytes!);

    // 1) Direct test via launchDetachedDaemonRuntimeSwitchRunner for win32 schtasks between /Create and /Run:
    const winScriptDir = mkdtempSync(join(root, 'win-handoff-'));
    const calls: string[][] = [];
    let allowWinRun = true;
    await expect(launchDetachedDaemonRuntimeSwitchRunner({
      scriptDir: winScriptDir,
      platform: 'win32',
      runtimeRoot: rtRoot,
      stagedReleaseDir: rel10,
      targetVersion: '1.1.0',
      stateDir: state,
      homeDir: root,
      keepTargets: [rel10],
      canHandoff: () => allowWinRun,
      hostExecutor: async (_exe, args) => {
        calls.push([...args]);
        if (args[0] === '/Create') {
          allowWinRun = false; // RD connects between /Create and /Run!
        }
        return { stdout: '', stderr: '' };
      },
    })).rejects.toMatchObject({ name: 'DaemonRuntimeHandoffDeferredError' });
    // /Create ran, /Run was NEVER called, and /Delete cleaned up the unstarted scheduled task!
    expect(calls.map((c) => c[0])).toEqual(['/Create', '/Delete']);

    // 2) Full upgradeBundledDaemonRuntime returns blocked:session_busy without spawning and releases lock + staged release!
    let allowHandoff = true;
    const spawnRunner = vi.fn();
    const curLayout = writeRunnableTree(rel10, '1.0.0');
    switchDaemonRuntimeCurrentPointer(rtRoot, rel10, hostPlatform);
    const bundledRes = await upgradeBundledDaemonRuntime({
      platform: hostPlatform,
      arch: process.arch,
      currentVersion: '1.0.0',
      targetVersion: '1.1.0',
      execPath: curLayout.nodePath,
      entryScriptPath: curLayout.entryPath,
      userHome: root,
      runtimeRootOverride: rtRoot,
      env: { ...process.env, IMCODES_STATE_DIR: state },
      detachedHandoff: true,
      wasRunning: false,
      source: {
        kind: 'server',
        serverUrl: 'https://im.example',
        serverId: 'srv-1',
        token: 'tok-1',
        fetchImpl: (async (url: string | URL | Request) => {
          const s = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
          if (s.includes(`asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.DAEMON_RUNTIME_MANIFEST}`)) {
            return new Response(art.manifestBytes, {
              status: 200,
              headers: { [CONTROLLED_NODE_ARTIFACT_HEADERS.SHA256]: sha256(art.manifestBytes) },
            });
          }
          if (s.includes(`asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.DAEMON_RUNTIME}`)) {
            allowHandoff = false; // RD connects during archive download!
            return new Response(art.archiveBytes, {
              status: 200,
              headers: {
                [CONTROLLED_NODE_ARTIFACT_HEADERS.SHA256]: sha256(art.archiveBytes),
                [CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION]: '1.1.0',
                [CONTROLLED_NODE_ARTIFACT_HEADERS.RELEASE_MANIFEST_SHA256]: rmSha,
              },
            });
          }
          if (s.includes(`asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.DESKTOP_RELEASE_MANIFEST}`)) {
            return new Response(art.releaseManifestBytes, {
              status: 200,
              headers: { [CONTROLLED_NODE_ARTIFACT_HEADERS.SHA256]: rmSha },
            });
          }
          return new Response('not found', { status: 404 });
        }) as unknown as typeof fetch,
      },
      canHandoff: () => allowHandoff,
      spawnDetachedRunner: spawnRunner,
    });
    expect(bundledRes).toMatchObject({ status: 'blocked', reason: 'session_busy' });
    expect(spawnRunner).not.toHaveBeenCalled();
    expect(existsSync(join(state, DAEMON_RUNTIME_LOCK_DIR_NAME))).toBe(false);
    expect(existsSync(join(rtRoot, 'releases', '1.1.0'))).toBe(false);

    // 3) beforeDetachedHandoff & onDetachedHandoffAborted fire ONLY on final handoff gate / definite abort:
    const onAborted = vi.fn();
    let hookSeenBeforeSpawn = false;
    const hookBlocked = await upgradeBundledDaemonRuntime({
      platform: hostPlatform,
      arch: process.arch,
      currentVersion: '1.0.0',
      targetVersion: '1.1.0',
      execPath: curLayout.nodePath,
      entryScriptPath: curLayout.entryPath,
      userHome: root,
      runtimeRootOverride: rtRoot,
      env: { ...process.env, IMCODES_STATE_DIR: state },
      detachedHandoff: true,
      wasRunning: false,
      source: {
        kind: 'server',
        serverUrl: 'https://im.example',
        serverId: 'srv-1',
        token: 'tok-1',
        fetchImpl: (async (url: string | URL | Request) => {
          const s = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
          if (s.includes(`asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.DAEMON_RUNTIME_MANIFEST}`)) {
            return new Response(art.manifestBytes, { status: 200, headers: { [CONTROLLED_NODE_ARTIFACT_HEADERS.SHA256]: sha256(art.manifestBytes) } });
          }
          if (s.includes(`asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.DAEMON_RUNTIME}`)) {
            return new Response(art.archiveBytes, { status: 200, headers: { [CONTROLLED_NODE_ARTIFACT_HEADERS.SHA256]: sha256(art.archiveBytes), [CONTROLLED_NODE_ARTIFACT_HEADERS.VERSION]: '1.1.0', [CONTROLLED_NODE_ARTIFACT_HEADERS.RELEASE_MANIFEST_SHA256]: rmSha } });
          }
          if (s.includes(`asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.DESKTOP_RELEASE_MANIFEST}`)) {
            return new Response(art.releaseManifestBytes, { status: 200, headers: { [CONTROLLED_NODE_ARTIFACT_HEADERS.SHA256]: rmSha } });
          }
          return new Response('not found', { status: 404 });
        }) as unknown as typeof fetch,
      },
      beforeDetachedHandoff: async () => {
        hookSeenBeforeSpawn = true;
        return { ok: false, reason: 'session_busy' };
      },
      onDetachedHandoffAborted: onAborted,
      spawnDetachedRunner: spawnRunner,
    });
    expect(hookSeenBeforeSpawn).toBe(true);
    expect(hookBlocked).toMatchObject({ status: 'blocked', reason: 'session_busy' });
    expect(spawnRunner).not.toHaveBeenCalled();
  });

  it('verifies Authenticode signatures on staged Windows PE binaries with dual-trust and exact manifest binding before activation', async () => {
    const legacyAnchor = 'a'.repeat(64);
    const azureLeaf = 'b'.repeat(64);
    const rogueLeaf = 'c'.repeat(64);

    const buildWinArchiveFeed = async ({
      version,
      signer,
      signerIdentity,
    }: {
      version: string;
      signer?: string;
      signerIdentity?: string;
    }) => {
      const stageDir = makeTempDir('imcodes-win-rt-stage-');
      const feedDir = makeTempDir('imcodes-win-rt-feed-');
      writeFileSync(join(stageDir, 'node.exe'), Buffer.from(`win-node-${version}-${signer ?? 'unsigned'}`));
      for (const rel of DAEMON_RUNTIME_CRITICAL_ENTRY_PATHS) {
        const p = join(stageDir, rel);
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, rel.endsWith('package.json') ? JSON.stringify({ name: 'imcodes', version }) : '// entry\n');
      }
      const peHelper = join(stageDir, 'package', 'dist', 'computer-use-helper', 'win32-x64', 'open-computer-use.exe');
      mkdirSync(dirname(peHelper), { recursive: true });
      writeFileSync(peHelper, Buffer.from(`win-ocu-${version}`));

      const archivePath = join(feedDir, 'daemon-runtime-win32-x64.zip');
      writeFileSync(archivePath, Buffer.from(`zip-placeholder-${version}`));
      const { manifest, filesDocument } = await createDaemonRuntimeManifest({
        bundleRoot: stageDir,
        archivePath,
        os: 'win32',
        arch: 'x64',
        nodeVersion: 'v24.16.0',
        nodeProvider: 'official-node',
        nodeArchive: 'node-v24.16.0-win-x64.zip',
        nodeArchiveSha256: 'd'.repeat(64),
        buildCommit: '1234567890abcdef',
        buildVersion: version,
        ...(signer ? { authenticodeSignerSha256: signer } : {}),
        ...(signerIdentity ? { authenticodeSignerIdentity: signerIdentity } : {}),
      });
      writeFileSync(join(stageDir, DAEMON_RUNTIME_FILES_FILENAME), JSON.stringify(filesDocument));
      writeFileSync(join(feedDir, daemonRuntimeManifestFilename('win32-x64')), JSON.stringify(manifest, null, 2));

      const extractArchive = ({ destDir }: { destDir: string }) => {
        const copyTree = (src: string, dst: string) => {
          mkdirSync(dst, { recursive: true });
          for (const entry of readdirSync(src, { withFileTypes: true })) {
            const s = join(src, entry.name);
            const d = join(dst, entry.name);
            if (entry.isDirectory()) copyTree(s, d);
            else writeFileSync(d, readFileSync(s));
          }
        };
        copyTree(stageDir, destDir);
      };
      return { feedDir, extractArchive, peHelper };
    };

    const runWinUpgrade = async ({
      feedDir,
      extractArchive,
      trustedWindowsSignerSha256,
      windowsReleaseAnchorDir,
      verifyWindowsSigners,
    }: {
      feedDir: string;
      extractArchive: ({ destDir }: { destDir: string }) => void;
      trustedWindowsSignerSha256?: string;
      windowsReleaseAnchorDir?: string;
      verifyWindowsSigners: typeof import('../../src/node/windows-artifact-trust.js').verifyWindowsAuthenticodeSigners;
    }) => {
      const root = makeTempDir('imcodes-win-rt-root-');
      const rtRoot = join(root, 'runtime');
      const stateDir = join(root, 'state');
      mkdirSync(stateDir, { recursive: true });
      const prevRelease = join(rtRoot, 'releases', '1.0.0');
      mkdirSync(prevRelease, { recursive: true });
      writeFileSync(join(prevRelease, 'node.exe'), 'old-node');
      switchDaemonRuntimeCurrentPointer(rtRoot, prevRelease, 'win32');

      const events: string[] = [];
      const res = await upgradeBundledDaemonRuntime({
        platform: 'win32',
        arch: 'x64',
        currentVersion: '1.0.0',
        execPath: join(rtRoot, 'current', 'node.exe'),
        entryScriptPath: join(rtRoot, 'current', 'package', 'dist', 'src', 'index.js'),
        userHome: root,
        runtimeRootOverride: rtRoot,
        env: { ...process.env, IMCODES_STATE_DIR: stateDir },
        source: { kind: 'local', dir: feedDir },
        ...(trustedWindowsSignerSha256 !== undefined ? { trustedWindowsSignerSha256 } : {}),
        ...(windowsReleaseAnchorDir !== undefined ? { windowsReleaseAnchorDir } : {}),
        verifyWindowsSigners: (async (...args: Parameters<typeof verifyWindowsSigners>) => {
          events.push('verify_authenticode');
          return verifyWindowsSigners(...args);
        }) as typeof verifyWindowsSigners,
        extractArchive,
        healthCheck: async () => {
          events.push('health_check');
        },
        restartService: async () => {
          events.push('restart_service');
        },
      });
      return { res, events, rtRoot };
    };

    // 0. Build-time sealed anchor (`scripts/build-daemon-runtime.mjs`) writes `package/dist/src/daemon/windows-release-anchor.json`
    //    before `daemon-runtime.files.json` hashes the tree, and fails closed on invalid anchors.
    const sealedStageDir = makeTempDir('imcodes-win-rt-sealed-stage-');
    const anchorPath = writeWindowsDaemonRuntimeReleaseAnchor(sealedStageDir, legacyAnchor);
    const sealedAnchorDir = dirname(anchorPath);
    expect(readWindowsDaemonRuntimeReleaseAnchor(sealedAnchorDir)).toBe(legacyAnchor);
    expect(() => writeWindowsDaemonRuntimeReleaseAnchor(sealedStageDir, 'bad')).toThrow('invalid Windows daemon-runtime');
    const buildScriptSource = readFileSync(resolve('scripts/build-daemon-runtime.mjs'), 'utf8');
    const anchorCallIdx = buildScriptSource.indexOf('writeWindowsDaemonRuntimeReleaseAnchor(stageDir, authenticodeSignerSha256)');
    const filesDocIdx = buildScriptSource.indexOf('createDaemonRuntimeFilesDocument({');
    expect(anchorCallIdx).toBeGreaterThan(-1);
    expect(anchorCallIdx).toBeLessThan(filesDocIdx);

    // 1. Sealed runtime anchor (without test trustedWindowsSignerSha256 override): accepts legacy-signed package BEFORE healthCheck.
    const legacyFeed = await buildWinArchiveFeed({ version: '1.1.0', signer: legacyAnchor });
    const legacyCalls: unknown[][] = [];
    const legacyRun = await runWinUpgrade({
      feedDir: legacyFeed.feedDir,
      extractArchive: legacyFeed.extractArchive,
      windowsReleaseAnchorDir: sealedAnchorDir,
      verifyWindowsSigners: (async (...args: unknown[]) => {
        legacyCalls.push(args);
        return true;
      }) as never,
    });
    expect(legacyRun.res).toMatchObject({ status: 'upgraded', targetVersion: '1.1.0' });
    expect(legacyRun.events).toEqual(['verify_authenticode', 'health_check', 'restart_service', 'health_check']);
    expect(legacyCalls).toEqual([[
      expect.arrayContaining([
        expect.stringContaining('node.exe'),
        expect.stringContaining('open-computer-use.exe'),
      ]),
      legacyAnchor,
      undefined,
      { expectedManifestSignerSha256: legacyAnchor },
    ]]);

    // 2. Rotated Azure-signed package: accepted against sealed legacy anchor, binding node.exe + staged .exe to exact Azure leaf & identity.
    const azureFeed = await buildWinArchiveFeed({
      version: '1.2.0',
      signer: azureLeaf,
      signerIdentity: AZURE_ARTIFACT_SIGNING_PUBLISHER_ID,
    });
    const azureCalls: unknown[][] = [];
    const azureWithAnchor = await runWinUpgrade({
      feedDir: azureFeed.feedDir,
      extractArchive: azureFeed.extractArchive,
      windowsReleaseAnchorDir: sealedAnchorDir,
      verifyWindowsSigners: (async (...args: unknown[]) => {
        azureCalls.push(args);
        return true;
      }) as never,
    });
    expect(azureWithAnchor.res).toMatchObject({ status: 'upgraded', targetVersion: '1.2.0' });
    expect(azureCalls).toEqual([[
      expect.arrayContaining([expect.stringContaining('node.exe'), expect.stringContaining('open-computer-use.exe')]),
      legacyAnchor,
      undefined,
      {
        expectedManifestSignerSha256: azureLeaf,
        expectedManifestSignerIdentity: AZURE_ARTIFACT_SIGNING_PUBLISHER_ID,
      },
    ]]);

    // 3. Default unanchored production entrypoint (NO trustedWindowsSignerSha256 and NO sealed anchor) MUST fail closed
    //    for legacy-signed, Azure-signed, AND unsigned Windows releases — never trusting the candidate manifest's self-reported signer!
    const unreachedHealth = vi.fn(async () => true);
    const unreachedVerify = vi.fn(async () => true);
    for (const unanchoredFeed of [
      legacyFeed,
      azureFeed,
      await buildWinArchiveFeed({ version: '1.4.0' }),
    ]) {
      await expect(runWinUpgrade({
        feedDir: unanchoredFeed.feedDir,
        extractArchive: unanchoredFeed.extractArchive,
        verifyWindowsSigners: unreachedVerify as never,
      })).rejects.toThrow('daemon_runtime_windows_signer_anchor_invalid');
    }
    expect(unreachedVerify).not.toHaveBeenCalled();

    // 4. With valid sealed anchor: rejects mismatched non-Azure signer, bogus identity, missing signer, empty anchor override, and failed Authenticode probe BEFORE healthCheck.
    const rogueFeed = await buildWinArchiveFeed({ version: '1.3.0', signer: rogueLeaf });
    await expect(runWinUpgrade({
      feedDir: rogueFeed.feedDir,
      extractArchive: rogueFeed.extractArchive,
      windowsReleaseAnchorDir: sealedAnchorDir,
      verifyWindowsSigners: unreachedHealth as never,
    })).rejects.toThrow('daemon_runtime_windows_signer_untrusted');
    expect(unreachedHealth).not.toHaveBeenCalled();

    const unsignedFeed = await buildWinArchiveFeed({ version: '1.4.0' });
    await expect(runWinUpgrade({
      feedDir: unsignedFeed.feedDir,
      extractArchive: unsignedFeed.extractArchive,
      windowsReleaseAnchorDir: sealedAnchorDir,
      verifyWindowsSigners: unreachedHealth as never,
    })).rejects.toThrow('daemon_runtime_windows_signer_missing');
    expect(unreachedHealth).not.toHaveBeenCalled();

    await expect(runWinUpgrade({
      feedDir: azureFeed.feedDir,
      extractArchive: azureFeed.extractArchive,
      trustedWindowsSignerSha256: '',
      verifyWindowsSigners: unreachedHealth as never,
    })).rejects.toThrow('daemon_runtime_windows_signer_anchor_invalid');

    await expect(runWinUpgrade({
      feedDir: azureFeed.feedDir,
      extractArchive: azureFeed.extractArchive,
      windowsReleaseAnchorDir: sealedAnchorDir,
      verifyWindowsSigners: (async () => false) as never,
    })).rejects.toThrow('daemon_runtime_windows_authenticity_failed');
  });

  it('accepts bundled symlink-free npm/npx scripts in verifyStagedDaemonRuntimeTree and rejects symlinks or tampered npx entries', async () => {
    const version = '2.3.4';
    const stageDir = makeTempDir('imcodes-npm-upgrade-check-');
    mkdirSync(join(stageDir, 'bin'), { recursive: true });
    writeFileSync(join(stageDir, 'bin', 'node'), 'node-bin', { mode: 0o755 });
    writeFileSync(join(stageDir, 'bin', 'npm'), '#!/bin/sh\necho npm\n', { mode: 0o755 });
    writeFileSync(join(stageDir, 'bin', 'npx'), '#!/bin/sh\necho npx\n', { mode: 0o755 });
    const npmBinDir = join(stageDir, 'lib', 'node_modules', 'npm', 'bin');
    mkdirSync(npmBinDir, { recursive: true });
    writeFileSync(join(stageDir, 'lib', 'node_modules', 'npm', 'package.json'), JSON.stringify({ name: 'npm', version: '10.0.0' }));
    writeFileSync(join(npmBinDir, 'npm-cli.js'), '// npm-cli\n');
    writeFileSync(join(npmBinDir, 'npx-cli.js'), '// npx-cli\n');

    for (const rel of DAEMON_RUNTIME_CRITICAL_ENTRY_PATHS) {
      const p = join(stageDir, rel);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, rel.endsWith('package.json') ? JSON.stringify({ name: 'imcodes', version }) : '// entry\n');
    }

    const filesDoc = await createDaemonRuntimeFilesDocument({
      bundleRoot: stageDir,
      os: process.platform === 'darwin' ? 'darwin' : 'linux',
      arch: process.arch === 'arm64' ? 'arm64' : 'x64',
      nodeVersion: 'v24.16.0',
      nodeProvider: 'official-node',
      nodeArchive: `node-v24.16.0-${process.platform === 'darwin' ? 'darwin' : 'linux'}-${process.arch === 'arm64' ? 'arm64' : 'x64'}.tar.gz`,
      nodeArchiveSha256: 'e'.repeat(64),
      buildCommit: '1234567890abcdef',
      buildVersion: version,
      requireNpmToolchain: true,
    });
    writeFileSync(join(stageDir, DAEMON_RUNTIME_FILES_FILENAME), JSON.stringify(filesDoc));

    expect(() => verifyStagedDaemonRuntimeTree(
      stageDir,
      process.platform === 'darwin' ? 'darwin' : 'linux',
      version,
      { manifestFiles: filesDoc.files },
    )).not.toThrow();

    // Tampered npx-cli.js digest must be rejected.
    writeFileSync(join(npmBinDir, 'npx-cli.js'), '// tampered\n');
    expect(() => verifyStagedDaemonRuntimeTree(
      stageDir,
      process.platform === 'darwin' ? 'darwin' : 'linux',
      version,
      { manifestFiles: filesDoc.files },
    )).toThrow(/digest_mismatch:lib\/node_modules\/npm\/bin\/npx-cli\.js/u);
    writeFileSync(join(npmBinDir, 'npx-cli.js'), '// npx-cli\n');

    // Escaping symlink in bin/npx must be rejected.
    if (process.platform !== 'win32') {
      rmSync(join(stageDir, 'bin', 'npx'));
      symlinkSync('../../../escape-npx', join(stageDir, 'bin', 'npx'));
      expect(() => verifyStagedDaemonRuntimeTree(
        stageDir,
        process.platform === 'darwin' ? 'darwin' : 'linux',
        version,
        { manifestFiles: filesDoc.files },
      )).toThrow(/daemon_runtime_symlink_escape/u);
    }
  });
});
