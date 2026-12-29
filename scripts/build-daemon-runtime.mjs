#!/usr/bin/env node
/**
 * Build and verify the standalone, relocatable, read-only Coding Daemon runtime
 * bundle (`daemon-runtime/<os>-<arch>`).
 *
 * Reuses official Node download + SHASUMS256 verification and platform signing
 * tooling without cramming daemon native addons into `imcodes-node` or inside
 * `aiDesk.to by IM.codes.app`.
 */

import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  readSync,
  closeSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DAEMON_RUNTIME_FILES_FILENAME,
  DEFAULT_DAEMON_RUNTIME_NODE_VERSION,
  buildBundledImcodesPosixShWrapper,
  buildBundledImcodesWindowsCmdWrapper,
  buildBundledPosixShWrapper,
  buildBundledWindowsCmdWrapper,
  copyAndPruneNpmDir,
  createArchiveFromDir,
  createDaemonRuntimeFilesDocument,
  createDaemonRuntimeManifest,
  extractArchiveToDir,
  parseDaemonRuntimeTarget,
  pruneStagedNodeModulesForTarget,
  removeDirForceSync,
  resolvePlatformCommand,
  resolveTargetNpmToolchainPaths,
  shouldKeepPackageLockEntry,
  verifyDaemonRuntimeArchive,
  writeDaemonRuntimeJson,
} from './daemon-runtime-artifacts.mjs';
import {
  DAEMON_RUNTIME_QODER_PRUNED_SUBDIRS,
  filterDaemonRuntimeOptionalDependencies,
  isExcludedDaemonRuntimePlatformSdkPackage,
  isIncludedDaemonRuntimeOptionalPeerPackage,
} from '../shared/daemon-runtime-packages.ts';
import {
  normalizeNodeExeBuildVersion,
  sha256File,
  verifyOfficialNodeArtifact,
} from './node-exe-artifacts.mjs';
import { appendCodesignKeychainArgs, runCodesignWithTimestampRetry } from './macos-release-signing.mjs';
import {
  buildWindowsSigningPsArgs,
  parsePrintedSignerSha256,
  resolveWindowsPowerShellPath,
  resolveWindowsSigningConfig,
} from './windows-signing-config.mjs';
import {
  OPENCODE_MAX_TARBALL_BYTES,
  OPENCODE_MIRROR_REGISTRY,
  OPENCODE_OFFICIAL_REGISTRY,
  extractBinaryFromTarGz,
  getOpenCodeBinaryName,
  resolveOpenCodePlatformPackage,
  verifyBufferIntegrity,
} from '../shared/opencode-cli.ts';
import { WINDOWS_CRT_SUBDIR } from '../shared/windows-crt-dlls.ts';
import {
  REQUIRED_WIN_CRT_DLLS,
  collectRequiredWinCrtDlls,
  resolveWinVcRedistDirs,
} from './windows-crt-collector.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '..');
const OFFICIAL_NODE_DIST = 'https://nodejs.org/dist';
const NODE_MIRROR = (process.env.NODE_EXE_MIRROR ?? OFFICIAL_NODE_DIST).replace(/\/+$/, '');

export function sh(file, args, opts = {}) {
  const { platform, env, execFileSyncImpl, ...spawnOpts } = opts;
  const resolved = resolvePlatformCommand(file, args, { platform, env });
  const run = execFileSyncImpl ?? execFileSync;
  return run(resolved.command, resolved.args, {
    stdio: 'inherit',
    ...(env !== undefined ? { env } : {}),
    ...spawnOpts,
    ...resolved.options,
  });
}

function parseArgs(argv) {
  const hostArch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const opts = {
    os: process.platform,
    arch: hostArch,
    outDir: join(repoRoot, 'dist-node-exe', 'daemon-runtime'),
    nodeVersion: process.env.DAEMON_RUNTIME_NODE_VERSION?.trim()
      || process.env.NODE_EXE_NODE_VERSION?.trim()
      || DEFAULT_DAEMON_RUNTIME_NODE_VERSION,
    nodeBin: process.env.DAEMON_RUNTIME_NODE_BIN?.trim() || '',
    opencodeBin: process.env.IMCODES_BUNDLED_OPENCODE_BIN?.trim() || '',
    opencodeRegistry: process.env.IMCODES_OPENCODE_REGISTRY?.trim() || '',
    skipOpencode: false,
    sourceNodeModules: join(repoRoot, 'node_modules'),
    explicitSourceNodeModules: false,
    buildVersion: '',
    skipBuild: false,
    keepStaging: false,
    requireVcCrt: false,
    stageDir: '',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--target') {
      const parsed = parseDaemonRuntimeTarget(argv[++i]);
      opts.os = parsed.os;
      opts.arch = parsed.arch;
    } else if (arg === '--os') {
      opts.os = argv[++i];
    } else if (arg === '--arch') {
      opts.arch = argv[++i];
    } else if (arg === '--out-dir') {
      opts.outDir = resolve(argv[++i]);
    } else if (arg === '--stage-dir') {
      opts.stageDir = resolve(argv[++i]);
      opts.keepStaging = true;
    } else if (arg === '--node-version') {
      opts.nodeVersion = argv[++i];
    } else if (arg === '--node-bin') {
      opts.nodeBin = resolve(argv[++i]);
    } else if (arg === '--opencode-bin') {
      opts.opencodeBin = resolve(argv[++i]);
    } else if (arg === '--opencode-registry') {
      opts.opencodeRegistry = argv[++i];
    } else if (arg === '--skip-opencode') {
      opts.skipOpencode = true;
    } else if (arg === '--source-node-modules') {
      opts.sourceNodeModules = resolve(argv[++i]);
      opts.explicitSourceNodeModules = true;
    } else if (arg === '--build-version') {
      opts.buildVersion = argv[++i];
    } else if (arg === '--skip-build') {
      opts.skipBuild = true;
    } else if (arg === '--keep-staging') {
      opts.keepStaging = true;
    } else if (arg === '--require-vc-crt') {
      opts.requireVcCrt = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'usage: build-daemon-runtime.mjs [--target <os>-<arch>] [--os <os> --arch <arch>] '
        + '[--out-dir <dir>] [--node-version <v24.x.y>] [--node-bin <path>] '
        + '[--opencode-bin <path>] [--opencode-registry <url>] [--skip-opencode] '
        + '[--source-node-modules <dir>] [--build-version <ver>] [--skip-build] [--keep-staging] '
        + '[--require-vc-crt]',
      );
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }

  return { ...opts, targetInfo: parseDaemonRuntimeTarget(opts.os, opts.arch) };
}

async function downloadFile(url, destination, redirect = 'follow') {
  const response = await fetch(url, { redirect });
  if (!response.ok) throw new Error(`download failed (${response.status}) for ${url}`);
  await writeFile(destination, Buffer.from(await response.arrayBuffer()));
}

async function resolveNodeBinary({ targetInfo, nodeVersion, nodeBinOverride, workDir }) {
  if (nodeBinOverride) {
    if (!existsSync(nodeBinOverride)) {
      throw new Error(`--node-bin does not exist: ${nodeBinOverride}`);
    }
    const versionOut = execFileSync(nodeBinOverride, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    if (!/^v\d+\.\d+\.\d+$/.test(versionOut)) {
      throw new Error(`unexpected --node-bin --version output: ${versionOut}`);
    }
    return {
      nodeBin: nodeBinOverride,
      nodeVersion: versionOut,
      nodeProvider: 'local-node-bin',
      nodeBinarySha256: await sha256File(nodeBinOverride),
    };
  }

  const nodePlatform = targetInfo.os === 'win32' ? 'win' : targetInfo.os;
  const dirName = `node-${nodeVersion}-${nodePlatform}-${targetInfo.arch}`;
  const cacheRoot = process.env.NODE_EXE_CACHE ?? join(tmpdir(), 'officialnode');
  const archiveName = `${dirName}.${targetInfo.isWindows ? 'zip' : 'tar.gz'}`;
  const archivePath = join(cacheRoot, archiveName);
  const archiveTemp = `${archivePath}.${process.pid}.tmp`;
  const shasumsPath = join(workDir, `SHASUMS256-${nodeVersion}.txt`);
  const nodeBin = targetInfo.isWindows
    ? join(cacheRoot, dirName, 'node.exe')
    : join(cacheRoot, dirName, 'bin', 'node');

  await mkdir(cacheRoot, { recursive: true });
  await mkdir(workDir, { recursive: true });

  await downloadFile(`${OFFICIAL_NODE_DIST}/${nodeVersion}/SHASUMS256.txt`, shasumsPath, 'error');
  if (!existsSync(archivePath)) {
    await rm(archiveTemp, { force: true });
    await downloadFile(`${NODE_MIRROR}/${nodeVersion}/${archiveName}`, archiveTemp);
    await rename(archiveTemp, archivePath);
  }
  const nodeArchiveSha256 = await verifyOfficialNodeArtifact(
    archivePath,
    archiveName,
    await readFile(shasumsPath, 'utf8'),
  );

  removeDirForceSync(join(cacheRoot, dirName));
  extractArchiveToDir(archivePath, targetInfo.isWindows ? 'zip' : 'tar.gz', cacheRoot, {
    stdio: 'inherit',
  });
  if (!existsSync(nodeBin)) {
    throw new Error(`verified Node archive did not contain ${nodeBin}`);
  }
  return {
    nodeBin,
    nodeVersion,
    nodeProvider: 'official-node',
    nodeArchive: archiveName,
    nodeArchiveSha256,
  };
}

function normalizeRegistryBaseUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || !parsed.hostname) return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString().replace(/\/+$/u, '');
  } catch {
    return null;
  }
}

async function fetchBufferWithLimit(fetchFn, url, { headers, timeoutMs, maxBytes, allowedProto }) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' && !(allowedProto === 'http:' && parsed.protocol === 'http:')) {
    throw new Error(`unsafe_opencode_url_protocol:${parsed.protocol}`);
  }
  const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs)
    : undefined;
  const res = await fetchFn(url, {
    ...(headers ? { headers } : {}),
    ...(signal ? { signal } : {}),
    redirect: 'follow',
  });
  if (!res.ok) {
    throw new Error(`http_${res.status}`);
  }
  const finalUrl = res.url;
  if (finalUrl) {
    const resolvedFinal = new URL(finalUrl);
    if (resolvedFinal.protocol !== 'https:' && !(allowedProto === 'http:' && resolvedFinal.protocol === 'http:')) {
      throw new Error(`unsafe_opencode_redirect_protocol:${resolvedFinal.protocol}`);
    }
  }
  const contentLength = Number.parseInt(res.headers?.get?.('content-length') ?? '', 10);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error(`opencode_download_too_large:${contentLength}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) {
    throw new Error(`opencode_download_too_large:${buf.length}`);
  }
  return buf;
}

/**
 * Resolve the official `opencode` CLI binary for a target runtime bundle, either
 * from an explicit `--opencode-bin` override or by downloading and integrity-verifying
 * the official platform npm tarball.
 */
export async function resolveOpenCodeCliForBundle({
  targetInfo,
  opencodeBinOverride = '',
  opencodeRegistry = '',
  registries,
  workDir,
  fetchImpl = fetch,
  metadataTimeoutMs = 15_000,
  tarballTimeoutMs = 60_000,
}) {
  if (opencodeBinOverride) {
    if (!existsSync(opencodeBinOverride)) {
      throw new Error(`--opencode-bin does not exist: ${opencodeBinOverride}`);
    }
    const st = statSync(opencodeBinOverride);
    if (!st.isFile() || st.size === 0) {
      throw new Error(`--opencode-bin must be a non-empty regular file: ${opencodeBinOverride}`);
    }
    return {
      opencodeBin: opencodeBinOverride,
      provider: 'local-opencode-bin',
      binarySha256: await sha256File(opencodeBinOverride),
    };
  }

  const packageName = resolveOpenCodePlatformPackage({
    platform: targetInfo.os,
    arch: targetInfo.arch,
    isMusl: false,
  });
  if (!packageName) {
    throw new Error(`unsupported opencode target platform: ${targetInfo.target}`);
  }

  const candidateRegistries = Array.isArray(registries)
    ? [...new Set(registries.map(normalizeRegistryBaseUrl).filter(Boolean))]
    : [...new Set([
      normalizeRegistryBaseUrl(opencodeRegistry),
      OPENCODE_OFFICIAL_REGISTRY,
      OPENCODE_MIRROR_REGISTRY,
    ].filter(Boolean))];
  if (candidateRegistries.length === 0) {
    throw new Error('no valid npm registry configured for opencode bundle download');
  }

  const binaryName = getOpenCodeBinaryName(targetInfo.os);
  const errors = [];
  for (const registry of candidateRegistries) {
    try {
      const regProto = new URL(registry).protocol;
      const metaUrl = `${registry}/${encodeURIComponent(packageName)}/latest`;
      const metaBuf = await fetchBufferWithLimit(fetchImpl, metaUrl, {
        headers: { accept: 'application/json' },
        timeoutMs: metadataTimeoutMs,
        maxBytes: 2 * 1024 * 1024,
        allowedProto: regProto,
      });
      const meta = JSON.parse(metaBuf.toString('utf8'));
      const dist = meta?.dist;
      const tarballUrl = typeof dist?.tarball === 'string' ? dist.tarball.trim() : '';
      if (!tarballUrl) throw new Error('missing_tarball_url');

      const tgzBuffer = await fetchBufferWithLimit(fetchImpl, tarballUrl, {
        timeoutMs: tarballTimeoutMs,
        maxBytes: OPENCODE_MAX_TARBALL_BYTES,
        allowedProto: regProto,
      });
      verifyBufferIntegrity(tgzBuffer, dist);
      const binaryBuf = extractBinaryFromTarGz(tgzBuffer, [`package/bin/${binaryName}`]);
      mkdirSync(workDir, { recursive: true });
      const destPath = join(workDir, binaryName);
      writeFileSync(destPath, binaryBuf, { mode: targetInfo.isWindows ? 0o644 : 0o755 });
      return {
        opencodeBin: destPath,
        provider: 'official-npm',
        packageName,
        version: typeof meta?.version === 'string' ? meta.version.trim() : undefined,
        registry,
        binarySha256: await sha256File(destPath),
      };
    } catch (err) {
      errors.push(`${registry}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  throw new Error(`failed to resolve bundled opencode (${packageName}): ${errors.join('; ')}`);
}

/**
 * Copy a resolved `opencode` CLI binary into `stageDir/bin/opencode[.exe]`
 * as a non-symlink regular file with POSIX executable bits.
 */
export function stageBundledOpenCodeCli({ stageDir, targetInfo, opencodeBinPath }) {
  const destPath = join(stageDir, ...targetInfo.opencodeRelativePath.split('/'));
  mkdirSync(dirname(destPath), { recursive: true });
  copyFileSync(opencodeBinPath, destPath);
  if (!targetInfo.isWindows) {
    chmodSync(destPath, 0o755);
  }
  return destPath;
}

export function buildRuntimePackageJson(sourcePackageJson, buildVersion) {
  const filteredOptionalDependencies = filterDaemonRuntimeOptionalDependencies(sourcePackageJson.optionalDependencies);
  const pkg = {
    name: sourcePackageJson.name,
    version: buildVersion || sourcePackageJson.version,
    description: sourcePackageJson.description,
    license: sourcePackageJson.license,
    ...(sourcePackageJson.repository ? { repository: sourcePackageJson.repository } : {}),
    bin: sourcePackageJson.bin,
    type: sourcePackageJson.type,
    main: sourcePackageJson.main,
    engines: sourcePackageJson.engines,
    scripts: {},
    dependencies: sourcePackageJson.dependencies ?? {},
    ...(filteredOptionalDependencies ? { optionalDependencies: filteredOptionalDependencies } : {}),
    ...(sourcePackageJson.overrides ? { overrides: sourcePackageJson.overrides } : {}),
    ...(sourcePackageJson.bundleDependencies ? { bundleDependencies: sourcePackageJson.bundleDependencies } : {}),
  };
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

export function stageProductionNodeModules(sourceNodeModules, destNodeModules, packageLock, targetInfo, options = {}) {
  if (!existsSync(sourceNodeModules)) {
    throw new Error(`source node_modules does not exist: ${sourceNodeModules}`);
  }
  const fallbackNodeModulesDir = options.fallbackNodeModulesDir;
  const lockPackages = packageLock.packages ?? {};
  mkdirSync(destNodeModules, { recursive: true });

  const makeCopyFilter = (rootNmDir, isQoderSdk = false) => (src) => {
    const lst = lstatSync(src);
    if (lst.isSymbolicLink()) return false;
    const base = src.split(/[\\/]/).pop() ?? '';
    if (base === '.bin' || base === '.cache') return false;

    const relFromRootNm = relative(rootNmDir, src).replaceAll('\\', '/');
    if (!relFromRootNm) return true;
    if (isQoderSdk && relFromRootNm.startsWith('@qoder-ai/qoder-agent-sdk/')) {
      const relInQoder = relFromRootNm.slice('@qoder-ai/qoder-agent-sdk/'.length);
      if (DAEMON_RUNTIME_QODER_PRUNED_SUBDIRS.some((sub) => relInQoder === sub || relInQoder.startsWith(`${sub}/`))) {
        return false;
      }
    }
    const lockKey = `node_modules/${relFromRootNm}`;
    // Check package boundaries at any depth (both lockfile-tracked and lockless nested trees).
    const packageTail = relFromRootNm.includes('/node_modules/')
      ? relFromRootNm.slice(relFromRootNm.lastIndexOf('/node_modules/') + '/node_modules/'.length)
      : relFromRootNm;
    const segments = packageTail.split('/');
    const isPkgRoot = segments.length === 1 || (segments[0].startsWith('@') && segments.length === 2);
    if (isPkgRoot) {
      if (isExcludedDaemonRuntimePlatformSdkPackage(packageTail)) {
        return false;
      }
      if (relFromRootNm.includes('/node_modules/') && lockPackages[lockKey]) {
        return shouldKeepPackageLockEntry(lockKey, lockPackages[lockKey], targetInfo);
      }
    }
    return true;
  };

  const resolveContainedPackageDir = (rootNmDir, relPkg) => {
    if (!rootNmDir || !existsSync(rootNmDir)) return null;
    let rootReal;
    try {
      rootReal = realpathSync(rootNmDir);
    } catch {
      return null;
    }
    const rootPrefix = rootReal.endsWith('/') || rootReal.endsWith('\\') ? rootReal : `${rootReal}${rootReal.includes('\\') ? '\\' : '/'}`;
    let cur = rootNmDir;
    for (const seg of relPkg.split('/')) {
      cur = join(cur, seg);
      let lst;
      try {
        lst = lstatSync(cur);
      } catch {
        return null;
      }
      // Reject symlinks/junctions at scope OR package level below the trusted node_modules root.
      if (lst.isSymbolicLink() || !lst.isDirectory()) return null;
      let curReal;
      try {
        curReal = realpathSync(cur);
      } catch {
        return null;
      }
      if (curReal !== rootReal && !curReal.startsWith(rootPrefix)) return null;
    }
    return cur;
  };

  for (const [lockKey, pkgMeta] of Object.entries(lockPackages)) {
    if (!lockKey.startsWith('node_modules/')) continue;
    const rel = lockKey.slice('node_modules/'.length);
    if (rel.includes('node_modules/')) continue;
    if (!shouldKeepPackageLockEntry(lockKey, pkgMeta, targetInfo)) continue;

    let copyRootNm = sourceNodeModules;
    let srcPkgDir = resolveContainedPackageDir(sourceNodeModules, rel);
    if (!srcPkgDir && isIncludedDaemonRuntimeOptionalPeerPackage(rel) && fallbackNodeModulesDir) {
      const fallbackDir = resolveContainedPackageDir(fallbackNodeModulesDir, rel);
      if (fallbackDir) {
        copyRootNm = fallbackNodeModulesDir;
        srcPkgDir = fallbackDir;
      }
    }
    if (!srcPkgDir) continue;
    const destPkgDir = join(destNodeModules, ...rel.split('/'));
    mkdirSync(dirname(destPkgDir), { recursive: true });
    cpSync(srcPkgDir, destPkgDir, {
      recursive: true,
      dereference: false,
      filter: makeCopyFilter(copyRootNm, rel === '@qoder-ai/qoder-agent-sdk'),
    });
  }

  return pruneStagedNodeModulesForTarget(destNodeModules, targetInfo);
}

function readUInt32(buf, offset, littleEndian) {
  return littleEndian ? buf.readUInt32LE(offset) : buf.readUInt32BE(offset);
}

function machoSupportsArch(filePath, targetArch) {
  const expectedCpu = targetArch === 'x64' ? 0x01000007 : 0x0100000c;
  const fd = openSync(filePath, 'r');
  try {
    const header = Buffer.allocUnsafe(1024);
    const bytesRead = readSync(fd, header, 0, header.length, 0);
    if (bytesRead < 8) return false;
    const beMagic = header.readUInt32BE(0);
    // Thin Mach-O 64-bit: 0xfeedfacf (BE) or 0xcffaedfe (LE -> CPU_TYPE at offset 4)
    if (beMagic === 0xfeedfacf || beMagic === 0xcffaedfe) {
      return readUInt32(header, 4, beMagic === 0xcffaedfe) === expectedCpu;
    }
    // Thin Mach-O 32-bit: 0xfeedface (BE) or 0xcefaedfe (LE)
    if (beMagic === 0xfeedface || beMagic === 0xcefaedfe) {
      return readUInt32(header, 4, beMagic === 0xcefaedfe) === expectedCpu;
    }
    // Universal/Fat Mach-O: 0xcafebabe (BE) or 0xbebafeca (swapped)
    if (beMagic === 0xcafebabe || beMagic === 0xbebafeca) {
      const nfat = header.readUInt32BE(4);
      const limit = Math.min(nfat, Math.floor((bytesRead - 8) / 20));
      for (let i = 0; i < limit; i += 1) {
        if (header.readUInt32BE(8 + i * 20) === expectedCpu) return true;
      }
      return false;
    }
    return false;
  } finally {
    closeSync(fd);
  }
}

export function buildCrossDarwinNpmCiInvocation({
  hostExecPath = process.execPath,
  nodeInfoNodeBin,
  targetArch,
  repoRoot: rootDir = repoRoot,
  baseEnv = process.env,
  npmCliPath,
} = {}) {
  const realHostExec = existsSync(hostExecPath) ? realpathSync(hostExecPath) : hostExecPath;
  const hostNpmCli = resolve(dirname(realHostExec), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const bundledNpmCli = nodeInfoNodeBin
    ? resolve(dirname(nodeInfoNodeBin), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')
    : '';
  const resolvedNpmCli = npmCliPath
    ?? (existsSync(hostNpmCli) ? hostNpmCli : bundledNpmCli || hostNpmCli);
  if (!existsSync(resolvedNpmCli)) {
    throw new Error(
      `cannot cross-stage darwin-${targetArch} node_modules automatically without npm at ${resolvedNpmCli}; pass --source-node-modules <dir>`,
    );
  }
  const hostBinDir = dirname(hostExecPath);
  const realHostBinDir = dirname(realHostExec);
  const pathPrefix = realHostBinDir === hostBinDir
    ? `${hostBinDir}:${join(rootDir, 'node_modules', '.bin')}`
    : `${hostBinDir}:${realHostBinDir}:${join(rootDir, 'node_modules', '.bin')}`;
  return {
    command: hostExecPath,
    args: [resolvedNpmCli, 'ci', '--omit=dev', '--ignore-scripts', `--cpu=${targetArch}`, '--os=darwin', '--no-audit', '--no-fund'],
    env: {
      ...baseEnv,
      HUSKY: '0',
      npm_config_arch: targetArch,
      npm_config_cpu: targetArch,
      npm_config_os: 'darwin',
      PATH: `${pathPrefix}:${baseEnv.PATH ?? ''}`,
    },
  };
}

export function buildCrossDarwinPrebuildInvocation({
  hostExecPath = process.execPath,
  targetArch,
  crossNodeModulesDir,
  baseEnv = process.env,
  prebuildInstallScript,
} = {}) {
  const pkgDir = join(crossNodeModulesDir, 'node-datachannel');
  const topBin = join(crossNodeModulesDir, 'prebuild-install', 'bin.js');
  const nestedBin = join(pkgDir, 'node_modules', 'prebuild-install', 'bin.js');
  const resolvedBin = prebuildInstallScript ?? (existsSync(topBin) ? topBin : nestedBin);
  if (!existsSync(resolvedBin)) {
    throw new Error(
      `cannot fetch darwin-${targetArch} node-datachannel prebuild without prebuild-install at ${resolvedBin}`,
    );
  }
  return {
    command: hostExecPath,
    args: [resolvedBin, '-r', 'napi', '--arch', targetArch, '--platform', 'darwin'],
    cwd: pkgDir,
    env: {
      ...baseEnv,
      npm_config_arch: targetArch,
      npm_config_platform: 'darwin',
    },
  };
}

export function verifyStagedDarwinNativeBinaries(packageDir, targetInfo, opts = {}) {
  if (targetInfo.os !== 'darwin') return;

  if (opts.nodeBinPath) {
    if (!existsSync(opts.nodeBinPath) || !isMachOBinary(opts.nodeBinPath) || !machoSupportsArch(opts.nodeBinPath, targetInfo.arch)) {
      throw new Error(
        `staged node binary ${opts.nodeBinPath} is missing or does not support target darwin-${targetInfo.arch}`,
      );
    }
  }
  if (opts.opencodeBinPath) {
    if (!existsSync(opts.opencodeBinPath) || !isMachOBinary(opts.opencodeBinPath) || !machoSupportsArch(opts.opencodeBinPath, targetInfo.arch)) {
      throw new Error(
        `staged opencode binary ${opts.opencodeBinPath} is missing or does not support target darwin-${targetInfo.arch}`,
      );
    }
  }

  const nodeModulesDir = join(packageDir, 'node_modules');
  if (!existsSync(nodeModulesDir)) return;

  if (existsSync(join(nodeModulesDir, 'sharp'))) {
    const sharpPkg = join(nodeModulesDir, '@img', `sharp-darwin-${targetInfo.arch}`);
    if (!existsSync(sharpPkg)) {
      throw new Error(
        `darwin-${targetInfo.arch} daemon-runtime is missing @img/sharp-darwin-${targetInfo.arch}; `
        + `pass --source-node-modules staged for darwin-${targetInfo.arch}`,
      );
    }
  }

  const nodePtyDir = join(nodeModulesDir, 'node-pty');
  if (existsSync(nodePtyDir)) {
    const prebuildNode = join(nodePtyDir, 'prebuilds', `darwin-${targetInfo.arch}`, 'pty.node');
    if (!existsSync(prebuildNode) || !isMachOBinary(prebuildNode) || !machoSupportsArch(prebuildNode, targetInfo.arch)) {
      throw new Error(
        `darwin-${targetInfo.arch} daemon-runtime is missing node-pty/prebuilds/darwin-${targetInfo.arch}/pty.node; `
        + `pass --source-node-modules staged for darwin-${targetInfo.arch}`,
      );
    }
  }

  const nodeDataChannelDir = join(nodeModulesDir, 'node-datachannel');
  if (existsSync(nodeDataChannelDir)) {
    const prebuiltDataChannel = join(nodeDataChannelDir, 'build', 'Release', 'node_datachannel.node');
    if (!existsSync(prebuiltDataChannel) || !isMachOBinary(prebuiltDataChannel) || !machoSupportsArch(prebuiltDataChannel, targetInfo.arch)) {
      throw new Error(
        `darwin-${targetInfo.arch} daemon-runtime is missing node-datachannel/build/Release/node_datachannel.node for darwin-${targetInfo.arch}; `
        + `pass --source-node-modules staged for darwin-${targetInfo.arch}`,
      );
    }
  }

  for (const { path } of walkRegularFiles(nodeModulesDir)) {
    const ext = extname(path).toLowerCase();
    const base = basename(path);
    if (ext !== '.node' && ext !== '.dylib' && base !== 'spawn-helper') continue;
    if (!isMachOBinary(path)) continue;
    if (!machoSupportsArch(path, targetInfo.arch)) {
      throw new Error(
        `staged native binary ${path} does not support target darwin-${targetInfo.arch}; `
        + `pass --source-node-modules staged for darwin-${targetInfo.arch}`,
      );
    }
  }
}

function isMachOBinary(filePath) {
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(4);
    const bytesRead = readSync(fd, buf, 0, 4, 0);
    if (bytesRead < 4) return false;
    const magic = buf.readUInt32BE(0);
    return magic === 0xfeedface
      || magic === 0xfeedfacf
      || magic === 0xcefaedfe
      || magic === 0xcffaedfe
      || magic === 0xcafebabe
      || magic === 0xbebafeca;
  } finally {
    closeSync(fd);
  }
}

function walkRegularFiles(dir) {
  const results = [];
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const entry of readdirSync(cur)) {
      const abs = join(cur, entry);
      const lst = lstatSync(abs);
      if (lst.isDirectory()) stack.push(abs);
      else if (lst.isFile()) results.push({ path: abs, mode: lst.mode });
    }
  }
  return results;
}

/**
 * Locate the bundled `npm` directory beside a Node binary (either a verified official
 * Node extraction or a `--node-bin` override that ships with sibling `npm`).
 */
export function discoverSiblingNpmDir(nodeBinPath, targetInfo) {
  const candidates = [];
  const addRootsFor = (binPath) => {
    const binDir = dirname(binPath);
    if (targetInfo.isWindows) {
      candidates.push(join(binDir, 'node_modules', 'npm'));
    } else {
      candidates.push(join(binDir, '..', 'lib', 'node_modules', 'npm'));
    }
  };
  addRootsFor(nodeBinPath);
  try {
    const real = realpathSync(nodeBinPath);
    if (real !== nodeBinPath) addRootsFor(real);
  } catch {
    // Ignore realpath failures on synthetic paths; primary check stays authoritative.
  }
  for (const candidate of candidates) {
    if (
      existsSync(candidate)
      && existsSync(join(candidate, 'package.json'))
      && existsSync(join(candidate, 'bin', 'npm-cli.js'))
      && existsSync(join(candidate, 'bin', 'npx-cli.js'))
    ) {
      return candidate;
    }
  }
  return null;
}

/**
 * Stage pruned `npm` and symlink-free `npm`/`npx` wrappers into `stageDir`.
 * Required for official Node archives; optional for minimal local `--node-bin` fixtures.
 */
export function stageBundledNpmToolchain({
  stageDir,
  nodeBinPath,
  nodeProvider,
  targetInfo,
  explicitNpmDir,
}) {
  const npmSourceDir = explicitNpmDir ?? discoverSiblingNpmDir(nodeBinPath, targetInfo);
  if (!npmSourceDir) {
    if (nodeProvider === 'official-node') {
      throw new Error(`verified Node distribution did not contain bundled npm beside ${nodeBinPath}`);
    }
    return { staged: false, filesCopied: 0, bytesPruned: 0, symlinksSkipped: 0 };
  }

  const npmPaths = resolveTargetNpmToolchainPaths(targetInfo);
  const destNpmDir = join(stageDir, ...npmPaths.npmDirRelativePath.split('/'));
  const copyStats = copyAndPruneNpmDir(npmSourceDir, destNpmDir);

  if (targetInfo.isWindows) {
    writeFileSync(join(stageDir, 'npm.cmd'), buildBundledWindowsCmdWrapper('npm-cli.js'));
    writeFileSync(join(stageDir, 'npx.cmd'), buildBundledWindowsCmdWrapper('npx-cli.js'));
  } else {
    const binDir = join(stageDir, 'bin');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, 'npm'), buildBundledPosixShWrapper('npm-cli.js'), { mode: 0o755 });
    writeFileSync(join(binDir, 'npx'), buildBundledPosixShWrapper('npx-cli.js'), { mode: 0o755 });
  }

  return {
    staged: true,
    ...copyStats,
  };
}

/**
 * Stage Microsoft-signed MSVC 2015–2022 VC++ CRT redistributable DLLs into
 * `<stageDir>/vc-crt/` for Windows `daemon-runtime` bundles so clean Windows
 * machines can resolve them via PATH fallback without touching System32.
 */
export function stageBundledWindowsCrtDlls({
  stageDir,
  targetInfo,
  env = process.env,
  execFn = execFileSync,
  hostPlatform = process.platform,
  hostArch = process.arch,
  requireCrt = false,
}) {
  if (!targetInfo?.isWindows) {
    return { staged: false, dlls: [], missing: [], dir: '' };
  }
  const destDir = join(stageDir, WINDOWS_CRT_SUBDIR);
  mkdirSync(destDir, { recursive: true });
  const sourceDirs = resolveWinVcRedistDirs({
    arch: targetInfo.arch,
    env,
    execFn,
    hostPlatform,
    hostArch,
  });
  const copied = collectRequiredWinCrtDlls(sourceDirs, destDir, new Set(), {
    arch: targetInfo.arch,
    strictPeDirs: sourceDirs,
  });
  const stagedLower = new Set(
    existsSync(destDir)
      ? readdirSync(destDir).map((name) => name.toLowerCase())
      : [],
  );
  const missing = REQUIRED_WIN_CRT_DLLS.filter((name) => !stagedLower.has(name.toLowerCase()));
  if (copied.length === 0) {
    rmSync(destDir, { recursive: true, force: true });
  }
  if (missing.length > 0) {
    const msg = `[build-daemon-runtime] Missing Windows VC++ CRT DLL(s) for ${targetInfo.target}: ${missing.join(', ')}`;
    if (requireCrt) {
      throw new Error(`${msg} (set IMCODES_WIN_VCREDIST_DIR or install MSVC Redistributable)`);
    }
    console.warn(`⚠️ ${msg}; continuing without complete ${WINDOWS_CRT_SUBDIR}/`);
  }
  return {
    staged: missing.length === 0,
    dlls: copied,
    missing,
    dir: copied.length > 0 ? destDir : '',
  };
}

/**
 * Collect every signable PE binary across a Windows `daemon-runtime` tree
 * (top-level `node.exe`, `node_modules/`, and `package/`), sorted deterministically.
 * Excludes top-level `vc-crt/` so Microsoft's original Authenticode signatures on
 * bundled VC++ CRT DLLs are preserved and never re-signed.
 * By default collects `.exe` and `.dll`; PC App assembly opts into `includeNodeAddons`
 * to cover native `.node` PE modules as well.
 */
export function collectWindowsSignablePeFiles(stageDir, { includeNodeAddons = false } = {}) {
  const nodeExe = join(stageDir, 'node.exe');
  const allowedExts = includeNodeAddons ? new Set(['.exe', '.dll', '.node']) : new Set(['.exe', '.dll']);
  const crtPrefix = `${WINDOWS_CRT_SUBDIR.toLowerCase()}/`;
  const seen = new Set();
  const extra = [];
  for (const { path } of walkRegularFiles(stageDir)) {
    const relPosix = relative(stageDir, path).replaceAll('\\', '/').toLowerCase();
    if (relPosix.startsWith(crtPrefix)) continue;
    const ext = extname(path).toLowerCase();
    if (!allowedExts.has(ext)) continue;
    if (path === nodeExe) continue;
    if (!seen.has(path)) {
      seen.add(path);
      extra.push(path);
    }
  }
  extra.sort();
  return existsSync(nodeExe) ? [nodeExe, ...extra] : extra;
}

function normalizePosixExecutableBits(stageDir) {
  const binDir = join(stageDir, 'bin');
  const execFiles = new Set([
    join(binDir, 'node'),
    join(binDir, 'imcodes'),
    join(binDir, 'npm'),
    join(binDir, 'npx'),
    join(binDir, 'opencode'),
  ]);
  for (const entry of walkRegularFiles(stageDir)) {
    const ext = extname(entry.path).toLowerCase();
    const isBinaryOrScript = execFiles.has(entry.path)
      || ext === '.node'
      || ext === '.dylib'
      || ext === '.sh'
      || entry.path.endsWith('/spawn-helper')
      || /\.so(?:\.\d+)*$/.test(entry.path)
      || (entry.mode & 0o111) !== 0;
    chmodSync(entry.path, isBinaryOrScript ? 0o755 : 0o644);
  }
}

export function signMacosBundle(stageDir, { shFn = sh, codesignRetryFn = runCodesignWithTimestampRetry, env = process.env } = {}) {
  if (process.platform !== 'darwin') return undefined;
  const identity = env.IMCODES_MACOS_SIGNING_IDENTITY?.trim() ?? '';
  if (identity && !/^[A-F0-9]{40}$/i.test(identity)) {
    throw new Error('IMCODES_MACOS_SIGNING_IDENTITY must be a SHA-1 fingerprint');
  }
  const nodePath = join(stageDir, 'bin', 'node');
  const opencodePath = join(stageDir, 'bin', 'opencode');
  const entitlementsPath = join(repoRoot, 'native', 'macos-node', 'daemon-runtime.entitlements');

  // Sign embedded native binaries inside-out before signing bin/opencode and bin/node, leaving
  // upstream Apple-notarized .app bundles under computer-use-helper untouched.
  const cuHelperRoot = `${join(stageDir, 'package', 'dist', 'computer-use-helper')}/`;
  const packageMachOs = walkRegularFiles(join(stageDir, 'package'))
    .filter(({ path, mode }) => {
      if (path.startsWith(cuHelperRoot)) return false;
      const ext = extname(path).toLowerCase();
      return ext === '.node'
        || ext === '.dylib'
        || /\.so(?:\.\d+)*$/.test(path)
        || (mode & 0o111) !== 0;
    })
    .filter(({ path }) => isMachOBinary(path))
    .map(({ path }) => path);

  for (const binary of packageMachOs) {
    if (!identity) {
      shFn('codesign', ['--force', '--sign', '-', binary]);
    } else {
      codesignRetryFn(
        'codesign',
        appendCodesignKeychainArgs(
          ['--force', '--timestamp', '--options', 'runtime', '--sign', identity, binary],
          env.IMCODES_MACOS_KEYCHAIN_PATH,
        ),
        {},
        { keychainPath: env.IMCODES_MACOS_KEYCHAIN_PATH ?? '' },
      );
    }
  }

  const runtimeBins = [
    ...(existsSync(opencodePath) ? [opencodePath] : []),
    nodePath,
  ];
  for (const binPath of runtimeBins) {
    if (!identity) {
      shFn('codesign', ['--force', '--sign', '-', binPath]);
    } else {
      codesignRetryFn(
        'codesign',
        appendCodesignKeychainArgs(
          [
            '--force',
            '--timestamp',
            '--options', 'runtime',
            '--entitlements', entitlementsPath,
            '--sign', identity,
            binPath,
          ],
          env.IMCODES_MACOS_KEYCHAIN_PATH,
        ),
        {},
        { keychainPath: env.IMCODES_MACOS_KEYCHAIN_PATH ?? '' },
      );
      shFn('codesign', ['--verify', '--strict', '--verbose=2', binPath]);
    }
  }
  return identity ? identity.toLowerCase() : undefined;
}

function signWindowsBundle(stageDir) {
  if (process.platform !== 'win32') return undefined;
  const signingConfig = resolveWindowsSigningConfig(process.env);
  if (!signingConfig) {
    // Keep official node.exe's upstream signature when no CI cert is configured.
    return undefined;
  }
  const ps = resolveWindowsPowerShellPath(process.env);

  const peFiles = collectWindowsSignablePeFiles(stageDir);

  const signOne = (artifactPath) => {
    const out = execFileSync(
      ps,
      [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', join(repoRoot, 'scripts', 'windows-sign-release-artifact.ps1'),
        ...buildWindowsSigningPsArgs({
          mode: 'Sign',
          artifactPath,
          config: signingConfig,
          printSignerSha256: true,
        }),
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
    );
    if (out) process.stdout.write(out);
    return parsePrintedSignerSha256(out);
  };

  const leafByFile = new Map();
  for (const artifactPath of peFiles) {
    leafByFile.set(artifactPath, signOne(artifactPath));
  }
  const uniqueLeaves = new Set(leafByFile.values());
  let finalLeafSha256 = leafByFile.get(peFiles[0]);
  if (uniqueLeaves.size > 1) {
    // If a short-lived Azure leaf rotated mid-bundle, re-sign the bundle so every PE inside shares one leaf SHA-256.
    const latestLeaf = [...uniqueLeaves].pop();
    for (const artifactPath of peFiles) {
      if (leafByFile.get(artifactPath) !== latestLeaf) {
        leafByFile.set(artifactPath, signOne(artifactPath));
      }
    }
    const postLeaves = new Set(leafByFile.values());
    if (postLeaves.size !== 1) {
      throw new Error('Windows daemon-runtime executables rotated across multiple leaves twice during bundle signing');
    }
    finalLeafSha256 = [...postLeaves][0];
  }

  return {
    authenticodeSignerSha256: finalLeafSha256,
    ...(signingConfig.mode === 'azure' ? { authenticodeSignerIdentity: signingConfig.publisherId } : {}),
  };
}

export const WINDOWS_DAEMON_RUNTIME_RELEASE_ANCHOR_FILENAME = 'windows-release-anchor.json';

/**
 * Persist the build's Windows release trust anchor inside the packaged runtime
 * tree before `daemon-runtime.files.json` seals its hash, so running Windows
 * `daemon-runtime` upgrades never bootstrap trust from a downloaded manifest.
 */
export function writeWindowsDaemonRuntimeReleaseAnchor(stageDir, signerSha256) {
  if (typeof signerSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(signerSha256)) {
    throw new Error('invalid Windows daemon-runtime release signer anchor SHA-256');
  }
  const anchorDir = join(stageDir, 'package', 'dist', 'src', 'daemon');
  mkdirSync(anchorDir, { recursive: true });
  const anchorPath = join(anchorDir, WINDOWS_DAEMON_RUNTIME_RELEASE_ANCHOR_FILENAME);
  writeFileSync(
    anchorPath,
    `${JSON.stringify({ schemaVersion: 1, authenticodeSignerSha256: signerSha256 }, null, 2)}\n`,
    { mode: 0o644 },
  );
  return anchorPath;
}

function createBundleArchive(stageDir, archivePath, targetInfo) {
  rmSync(archivePath, { force: true });
  const topEntries = readdirSync(stageDir).sort();
  createArchiveFromDir(stageDir, archivePath, targetInfo.archiveFormat, {
    stdio: 'inherit',
    topEntries,
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { targetInfo } = opts;

  if (!opts.skipBuild) {
    sh(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], { cwd: repoRoot });
  }
  if (!existsSync(join(repoRoot, 'dist', 'src', 'index.js'))) {
    throw new Error('dist/src/index.js missing; run `npm run build` or omit --skip-build');
  }

  const packageJson = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'));
  const packageLock = JSON.parse(await readFile(join(repoRoot, 'package-lock.json'), 'utf8'));
  const rawVersion = opts.buildVersion || (typeof packageJson.version === 'string' ? packageJson.version : '0.0.0');
  const buildVersion = normalizeNodeExeBuildVersion(rawVersion);
  const buildCommit = (process.env.GITHUB_SHA
    ?? execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' })).trim();

  const workDir = mkdtempSync(join(tmpdir(), `imcodes-daemon-runtime-${targetInfo.target}-`));
  const stageDir = opts.stageDir || join(workDir, 'stage');
  try {
    removeDirForceSync(stageDir);
    mkdirSync(stageDir, { recursive: true });
    mkdirSync(opts.outDir, { recursive: true });

    const nodeInfo = await resolveNodeBinary({
      targetInfo,
      nodeVersion: opts.nodeVersion,
      nodeBinOverride: opts.nodeBin,
      workDir,
    });

    const destNodePath = join(stageDir, ...targetInfo.nodeRelativePath.split('/'));
    await mkdir(dirname(destNodePath), { recursive: true });
    await copyFile(nodeInfo.nodeBin, destNodePath);

    let destOpencodePath = null;
    if (!opts.skipOpencode) {
      const opencodeInfo = await resolveOpenCodeCliForBundle({
        targetInfo,
        opencodeBinOverride: opts.opencodeBin,
        opencodeRegistry: opts.opencodeRegistry,
        workDir,
      });
      destOpencodePath = stageBundledOpenCodeCli({
        stageDir,
        targetInfo,
        opencodeBinPath: opencodeInfo.opencodeBin,
      });
    }

    const npmToolchainStats = stageBundledNpmToolchain({
      stageDir,
      nodeBinPath: nodeInfo.nodeBin,
      nodeProvider: nodeInfo.nodeProvider,
      targetInfo,
    });

    const packageDir = join(stageDir, 'package');
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(join(packageDir, 'package.json'), buildRuntimePackageJson(packageJson, buildVersion));
    cpSync(join(repoRoot, 'dist'), join(packageDir, 'dist'), {
      recursive: true,
      dereference: false,
      filter: (src) => !lstatSync(src).isSymbolicLink(),
    });
    cpSync(join(repoRoot, 'config'), join(packageDir, 'config'), { recursive: true, dereference: false });
    if (existsSync(join(repoRoot, 'bin'))) {
      cpSync(join(repoRoot, 'bin'), join(packageDir, 'bin'), { recursive: true, dereference: false });
    }
    const binDir = join(stageDir, 'bin');
    mkdirSync(binDir, { recursive: true });
    if (targetInfo.isWindows) {
      writeFileSync(join(binDir, 'imcodes.cmd'), buildBundledImcodesWindowsCmdWrapper());
    } else {
      writeFileSync(join(binDir, 'imcodes'), buildBundledImcodesPosixShWrapper(), { mode: 0o755 });
    }

    let sourceNodeModulesDir = opts.sourceNodeModules;
    if (
      process.platform === 'darwin'
      && targetInfo.os === 'darwin'
      && targetInfo.arch !== process.arch
      && !opts.explicitSourceNodeModules
    ) {
      const invocation = buildCrossDarwinNpmCiInvocation({
        hostExecPath: process.execPath,
        nodeInfoNodeBin: nodeInfo.nodeBin,
        targetArch: targetInfo.arch,
        repoRoot,
        baseEnv: process.env,
      });
      const crossDir = join(workDir, 'cross-node-modules');
      mkdirSync(crossDir, { recursive: true });
      cpSync(join(repoRoot, 'package.json'), join(crossDir, 'package.json'));
      cpSync(join(repoRoot, 'package-lock.json'), join(crossDir, 'package-lock.json'));
      execFileSync(invocation.command, invocation.args, {
        cwd: crossDir,
        env: invocation.env,
        stdio: 'inherit',
      });
      sourceNodeModulesDir = join(crossDir, 'node_modules');
      const nodeDataChannelDir = join(sourceNodeModulesDir, 'node-datachannel');
      if (existsSync(nodeDataChannelDir) && !existsSync(join(nodeDataChannelDir, 'build', 'Release', 'node_datachannel.node'))) {
        const prebuildInv = buildCrossDarwinPrebuildInvocation({
          hostExecPath: process.execPath,
          targetArch: targetInfo.arch,
          crossNodeModulesDir: sourceNodeModulesDir,
          baseEnv: invocation.env,
        });
        execFileSync(prebuildInv.command, prebuildInv.args, {
          cwd: prebuildInv.cwd,
          env: prebuildInv.env,
          stdio: 'inherit',
        });
      }
    }

    const pruneStats = stageProductionNodeModules(
      sourceNodeModulesDir,
      join(packageDir, 'node_modules'),
      packageLock,
      targetInfo,
      { fallbackNodeModulesDir: join(repoRoot, 'node_modules') },
    );

    if (targetInfo.os === 'win32') {
      const requireCrt = opts.requireVcCrt || (process.env.CI === 'true' && process.platform === 'win32');
      stageBundledWindowsCrtDlls({
        stageDir,
        targetInfo,
        requireCrt,
      });
    }

    if (targetInfo.os === 'darwin') {
      const cuBase = join(packageDir, 'dist', 'computer-use-helper');
      const targetCuDir = join(cuBase, targetInfo.target);
      if (existsSync(cuBase) && !existsSync(targetCuDir)) {
        for (const fallbackKey of ['darwin-universal', 'darwin-arm64', 'darwin-x64']) {
          const fallbackDir = join(cuBase, fallbackKey);
          if (existsSync(fallbackDir)) {
            cpSync(fallbackDir, targetCuDir, { recursive: true, dereference: false });
            rmSync(fallbackDir, { recursive: true, force: true });
            break;
          }
        }
      }
      verifyStagedDarwinNativeBinaries(packageDir, targetInfo, {
        nodeBinPath: destNodePath,
        ...(destOpencodePath ? { opencodeBinPath: destOpencodePath } : {}),
      });
    }

    if (!targetInfo.isWindows) {
      normalizePosixExecutableBits(stageDir);
    }

    const macosSigningIdentitySha1 = targetInfo.os === 'darwin' ? signMacosBundle(stageDir) : undefined;
    const windowsSignResult = targetInfo.os === 'win32' ? signWindowsBundle(stageDir) : undefined;
    const authenticodeSignerSha256 = windowsSignResult?.authenticodeSignerSha256;
    const authenticodeSignerIdentity = windowsSignResult?.authenticodeSignerIdentity;
    if (targetInfo.os === 'win32' && authenticodeSignerSha256) {
      writeWindowsDaemonRuntimeReleaseAnchor(stageDir, authenticodeSignerSha256);
    }

    const requireNpmToolchain = npmToolchainStats.staged || nodeInfo.nodeProvider === 'official-node';
    const requireOpencode = !opts.skipOpencode;
    const preFilesDoc = await createDaemonRuntimeFilesDocument({
      bundleRoot: stageDir,
      os: targetInfo.os,
      arch: targetInfo.arch,
      nodeVersion: nodeInfo.nodeVersion,
      nodeProvider: nodeInfo.nodeProvider,
      nodeArchive: nodeInfo.nodeArchive,
      nodeArchiveSha256: nodeInfo.nodeArchiveSha256,
      nodeBinarySha256: nodeInfo.nodeBinarySha256,
      buildCommit,
      buildVersion,
      requireNpmToolchain,
      requireOpencode,
    });
    await writeDaemonRuntimeJson(join(stageDir, DAEMON_RUNTIME_FILES_FILENAME), preFilesDoc);

    const archiveBaseName = `daemon-runtime-${targetInfo.target}`;
    const archivePath = join(opts.outDir, `${archiveBaseName}.${targetInfo.archiveFormat}`);
    const manifestPath = join(opts.outDir, `${archiveBaseName}.manifest.json`);

    createBundleArchive(stageDir, archivePath, targetInfo);

    const { manifest } = await createDaemonRuntimeManifest({
      bundleRoot: stageDir,
      archivePath,
      os: targetInfo.os,
      arch: targetInfo.arch,
      nodeVersion: nodeInfo.nodeVersion,
      nodeProvider: nodeInfo.nodeProvider,
      nodeArchive: nodeInfo.nodeArchive,
      nodeArchiveSha256: nodeInfo.nodeArchiveSha256,
      nodeBinarySha256: nodeInfo.nodeBinarySha256,
      buildCommit,
      buildVersion,
      authenticodeSignerSha256,
      authenticodeSignerIdentity,
      macosSigningIdentitySha1,
      requireNpmToolchain,
      requireOpencode,
      filesDocument: preFilesDoc,
    });
    await writeDaemonRuntimeJson(manifestPath, manifest);

    const verified = await verifyDaemonRuntimeArchive(manifestPath, {
      requireOfficialNode: nodeInfo.nodeProvider === 'official-node',
      requireNpmToolchain,
      requireOpencode,
    });

    const compressedMb = (verified.artifact.size / 1048576).toFixed(2);
    const uncompressedMb = (verified.totalUncompressedBytes / 1048576).toFixed(2);
    const prunedMb = ((pruneStats.bytesRemoved + npmToolchainStats.bytesPruned) / 1048576).toFixed(2);
    console.log(
      `✅ built & verified ${verified.artifact.fileName} (${verified.fileCount} files, `
      + `${uncompressedMb} MB uncompressed, ${compressedMb} MB compressed, pruned ${prunedMb} MB)\n`
      + `✅ wrote verified manifest at ${manifestPath}`,
    );
  } finally {
    if (!opts.keepStaging) {
      removeDirForceSync(workDir);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((err) => {
    console.error('build-daemon-runtime failed:', err?.message ?? err);
    process.exit(1);
  });
}
