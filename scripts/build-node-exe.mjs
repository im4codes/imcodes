#!/usr/bin/env node
// Build the self-contained controlled-node executable (task 7.1) via Node SEA.
//
// Codifies the flow validated on real macOS + Linux (see tasks 2.5):
//   1. Use the OFFICIAL statically-linked node for the target (nodejs.org / mirror)
//      — a package-manager node may be a dynamically-linked shim that fails SEA.
//   2. esbuild-bundle the thin entry (native-free; guarded by check-node-exe-deps.mjs).
//   3. Generate the SEA blob with THAT EXACT node binary (V8 must match, else the
//      exe crashes with `v8::ToLocalChecked Empty MaybeLocal`).
//   4. Copy the node binary → imcodes-node[.exe]; on macOS strip the signature
//      before postject and ad-hoc re-sign after.
//   5. postject-inject NODE_SEA_BLOB (macOS also needs --macho-segment-name NODE_SEA).
//
// SEA produces native Mach-O slices. macOS injects the same code-cache-free SEA
// blob into the official arm64 and x64 Node binaries, then combines them into a
// single Universal 2 executable.
import { build } from 'esbuild';
import { rawTextImportsPlugin } from './esbuild-raw-text-plugin.mjs';
import { execFileSync } from 'node:child_process';
import { mkdir, rm, copyFile, writeFile, chmod, stat, readFile, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
  createNodeExeManifest,
  normalizeNodeExeBuildVersion,
  verifyOfficialNodeArtifact,
  writeNodeExeManifest,
  NODE_EXE_MANIFEST_SUFFIX,
  sha256File,
} from './node-exe-artifacts.mjs';

import { CONTROLLED_NODE_ABI_PROFILES, ABI_MODERN, resolveNodeExeAbiProfile, verifyCompatNodeArtifact } from './controlled-node-abi.mjs';
import { appendCodesignKeychainArgs, runCodesignWithTimestampRetry } from './macos-release-signing.mjs';
import {
  buildWindowsSigningPsArgs,
  parsePrintedSignerSha256,
  resolveWindowsPowerShellPath,
  resolveWindowsSigningConfig,
} from './windows-signing-config.mjs';

const ABI_PROFILE = resolveNodeExeAbiProfile(process.env.NODE_EXE_ABI_PROFILE, process.platform, process.arch);
const compat = ABI_PROFILE === ABI_MODERN ? null : CONTROLLED_NODE_ABI_PROFILES.GLIBC217;
const NODE_VERSION = process.env.NODE_EXE_NODE_VERSION ?? compat?.nodeVersion ?? 'v22.11.0';
if (compat && NODE_VERSION !== compat.nodeVersion) throw new Error('compat runtime must match its reviewed version pin');
if (compat && process.env.NODE_EXE_MIRROR) throw new Error('community runtime uses its explicit pinned provider, not NODE_EXE_MIRROR');
const OFFICIAL_NODE_DIST = 'https://nodejs.org/dist';
const MIRROR = (process.env.NODE_EXE_MIRROR ?? OFFICIAL_NODE_DIST).replace(/\/+$/, '');
const SEA_FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

const platform = process.platform; // darwin | linux | win32
const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
const isWin = platform === 'win32';
const artifactArch = platform === 'darwin' ? 'universal' : arch;
const outName = compat ? compat.fileName : isWin ? 'imcodes-node.exe' : `imcodes-node-${platform === 'darwin' ? 'macos' : 'linux'}`;

const root = resolve(process.cwd());
const buildDir = join(root, 'dist-node-exe');
const workDir = join(process.env.NODE_EXE_WORK_ROOT ?? tmpdir(), `imcodes-node-build-${platform}-${arch}-${ABI_PROFILE}`);
const require = createRequire(import.meta.url);

function sh(file, args, opts = {}) { return execFileSync(file, args, { stdio: 'inherit', ...opts }); }

/**
 * Sign a macOS artifact for release, or ad-hoc when no release identity is set.
 *
 * Mirrors `runWindowsReleaseSigning`: a developer building locally gets the
 * ad-hoc signature the SEA needs to run at all, and CI -- where
 * `IMCODES_MACOS_SIGNING_IDENTITY` is exported by the signing step -- gets a
 * Developer ID signature under the hardened runtime, which is what
 * notarization requires.
 *
 * The entitlements are not optional decoration. V8 writes and executes machine
 * code, so without them the binary signs and notarizes cleanly and then dies on
 * launch, on a user's machine rather than in the build.
 */
function runMacosReleaseSigning(artifactPath) {
  if (platform !== 'darwin') return;
  const identity = process.env.IMCODES_MACOS_SIGNING_IDENTITY?.trim() ?? '';
  if (!identity) {
    // Ad-hoc. A macOS SEA must carry some signature or the loader refuses it.
    sh('codesign', ['--force', '--sign', '-', artifactPath]);
    return;
  }
  if (!/^[A-F0-9]{40}$/i.test(identity)) {
    // The fingerprint, never a common name: a name can match several
    // certificates and the release must pin the exact one.
    throw new Error('IMCODES_MACOS_SIGNING_IDENTITY must be a SHA-1 fingerprint');
  }
  runCodesignWithTimestampRetry(
    'codesign',
    appendCodesignKeychainArgs([
      '--force',
      '--timestamp',
      '--options', 'runtime',
      '--entitlements', join(root, 'native', 'macos-node', 'imcodes-node.entitlements'),
      '--sign', identity,
      artifactPath,
    ], process.env.IMCODES_MACOS_KEYCHAIN_PATH),
  );
  // Verify here rather than trusting the exit code: a signature that does not
  // satisfy its own designated requirement is rejected by notarization, and
  // finding that out now costs seconds instead of a round trip to Apple.
  sh('codesign', ['--verify', '--strict', '--verbose=2', artifactPath]);
}

function runWindowsReleaseSigning(mode, artifactPath, expectedSignerSha256 = '') {
  if (!isWin) return null;
  const signingConfig = mode === 'Sign'
    ? resolveWindowsSigningConfig(process.env, expectedSignerSha256 ? { expectedSignerSha256 } : {})
    : null;
  if (mode === 'Sign' && !signingConfig) return null;
  const powershell = resolveWindowsPowerShellPath(process.env);
  const scriptArgs = mode === 'Sign'
    ? buildWindowsSigningPsArgs({
        mode: 'Sign',
        artifactPath,
        config: signingConfig,
        printSignerSha256: true,
      })
    : ['-Mode', mode, '-ArtifactPath', artifactPath];
  const psArgs = [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    join(root, 'scripts', 'windows-sign-release-artifact.ps1'),
    ...scriptArgs,
  ];
  if (mode === 'Sign') {
    const out = execFileSync(powershell, psArgs, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    if (out) process.stdout.write(out);
    const signerSha256 = parsePrintedSignerSha256(out);
    return {
      signerSha256,
      ...(signingConfig.mode === 'azure' ? { signerIdentity: signingConfig.publisherId } : {}),
    };
  }
  sh(powershell, psArgs);
  return null;
}

async function resolveWindowsReleaseTrustAnchor(officialNodeBin) {
  if (!isWin) return '';
  const signingConfig = resolveWindowsSigningConfig(process.env);
  if (!signingConfig) return '';
  if (signingConfig.expectedSha256) return signingConfig.expectedSha256;
  const probePath = join(workDir, 'imcodes-azure-probe.exe');
  await rm(probePath, { force: true });
  await copyFile(officialNodeBin, probePath);
  try {
    runWindowsReleaseSigning('Remove', probePath);
    const signed = runWindowsReleaseSigning('Sign', probePath);
    if (!signed?.signerSha256) {
      throw new Error('Failed to capture Windows Azure release signer SHA-256 from probe executable');
    }
    return signed.signerSha256;
  } finally {
    await rm(probePath, { force: true });
  }
}

async function downloadFile(url, destination, redirect = 'follow') {
  const response = await fetch(url, { redirect });
  if (!response.ok) throw new Error(`download failed (${response.status}) for ${url}`);
  await writeFile(destination, Buffer.from(await response.arrayBuffer()));
}

async function ensureOfficialNode(targetArch = arch) {
  const nodePlatform = platform === 'win32' ? 'win' : platform; // darwin|linux|win
  const dirName = `node-${NODE_VERSION}-${nodePlatform}-${targetArch}`;
  const cacheRoot = process.env.NODE_EXE_CACHE ?? join(tmpdir(), 'officialnode');
  const archiveName = `${dirName}.${isWin ? 'zip' : 'tar.gz'}`;
  const archivePath = join(cacheRoot, archiveName);
  const archiveTemp = `${archivePath}.${process.pid}.tmp`;
  const shasumsPath = join(workDir, `SHASUMS256-${targetArch}.txt`);
  const nodeBin = isWin
    ? join(cacheRoot, dirName, 'node.exe')
    : join(cacheRoot, dirName, 'bin', 'node');
  await mkdir(cacheRoot, { recursive: true });
  await mkdir(workDir, { recursive: true });

  // The mirror is only a byte source. Trust is anchored to the official
  // nodejs.org SHASUMS256 entry for the exact archive on every build, including
  // cache hits. A corrupted cache or mirror response therefore fails closed.
  await downloadFile(`${OFFICIAL_NODE_DIST}/${NODE_VERSION}/SHASUMS256.txt`, shasumsPath, 'error');
  if (!existsSync(archivePath)) {
    await rm(archiveTemp, { force: true });
    await downloadFile(`${MIRROR}/${NODE_VERSION}/${archiveName}`, archiveTemp);
    await rename(archiveTemp, archivePath);
  }
  const nodeArchiveSha256 = await verifyOfficialNodeArtifact(archivePath, archiveName, await readFile(shasumsPath, 'utf8'));

  // Re-extract from the verified archive so a tampered extracted cache cannot
  // bypass archive verification.
  await rm(join(cacheRoot, dirName), { recursive: true, force: true });
  sh('tar', ['-xf', archivePath, '-C', cacheRoot]);
  if (!existsSync(nodeBin)) throw new Error(`verified Node archive did not contain ${nodeBin}`);
  return { nodeBin, nodeArchive: archiveName, nodeArchiveSha256 };
}

async function ensureCompatNode() {
  const cacheRoot = process.env.NODE_EXE_CACHE ?? join(tmpdir(), 'compatnode', ABI_PROFILE);
  await mkdir(cacheRoot, { recursive: true });
  const archivePath = join(cacheRoot, compat.nodeArchive);
  if (!existsSync(archivePath)) {
    const temp = `${archivePath}.${process.pid}.tmp`;
    try {
      // No redirects: the community provider is explicit, never presented as nodejs.org.
      await downloadFile(`${compat.dist}/${NODE_VERSION}/${compat.nodeArchive}`, temp, 'error');
      await verifyCompatNodeArtifact(temp);
      await rename(temp, archivePath);
    } finally {
      await rm(temp, { force: true });
    }
  }
  const nodeArchiveSha256 = await verifyCompatNodeArtifact(archivePath);
  const dirName = compat.nodeArchive.replace(/\.tar\.gz$/, '');
  await rm(join(cacheRoot, dirName), { recursive: true, force: true });
  sh('tar', ['-xf', archivePath, '-C', cacheRoot]);
  const nodeBin = join(cacheRoot, dirName, 'bin', 'node');
  if (await sha256File(nodeBin) !== compat.nodeBinarySha256) throw new Error('compatible Node binary checksum mismatch');
  return { nodeBin, nodeArchive: compat.nodeArchive, nodeArchiveSha256 };
}

async function main() {
  const officialNodes = platform === 'darwin'
    ? await Promise.all(['arm64', 'x64'].map((targetArch) => ensureOfficialNode(targetArch)))
    : [await (compat ? ensureCompatNode() : ensureOfficialNode())];
  const officialNode = officialNodes.find(({ nodeBin }) => nodeBin.includes(`-${arch}/`)) ?? officialNodes[0];
  if (!officialNode) throw new Error(`no official Node binary for build host architecture ${arch}`);
  await rm(workDir, { recursive: true, force: true });
  await mkdir(workDir, { recursive: true });
  await mkdir(buildDir, { recursive: true });

  // 2. Bundle the thin entry to a single CJS file.
  const packageJson = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const packageVersion = typeof packageJson.version === 'string' ? packageJson.version : '0.0.0';
  const buildVersion = normalizeNodeExeBuildVersion(process.env.IMCODES_BUILD_VERSION?.trim() || packageVersion);
  const windowsReleaseSignerSha256 = await resolveWindowsReleaseTrustAnchor(officialNode.nodeBin);
  const bundlePath = join(workDir, 'app.cjs');
  await build({
    entryPoints: [join(root, 'src/node/index.ts')],
    bundle: true, platform: 'node', format: 'cjs', outfile: bundlePath,
    external: ['bufferutil', 'utf8-validate'],
    plugins: [rawTextImportsPlugin],
    define: {
      'process.env.IMCODES_BUILD_VERSION': JSON.stringify(buildVersion),
      __IMCODES_NODE_ABI_PROFILE__: JSON.stringify(ABI_PROFILE),
      // `ws` probes these optional native accelerators with a caught
      // `require()` when they are not explicitly disabled. A SEA's injected
      // require can only load built-ins, so the harmless probe prints a large
      // warning before first-run installation begins. The bundled JS fallbacks
      // are already production-supported; compile the unavailable probes out.
      'process.env.WS_NO_BUFFER_UTIL': JSON.stringify('1'),
      'process.env.WS_NO_UTF_8_VALIDATE': JSON.stringify('1'),
      __IMCODES_WINDOWS_RELEASE_SIGNER_SHA256__: JSON.stringify(
        isWin ? windowsReleaseSignerSha256 : '',
      ),
    },
    logLevel: 'info',
  });

  // 3. Generate the SEA blob with the OFFICIAL node (V8 match).
  const seaConfig = join(workDir, 'sea-config.json');
  const blobPath = join(workDir, 'app.blob');
  await writeFile(seaConfig, JSON.stringify({ main: bundlePath, output: blobPath, disableExperimentalSEAWarning: true }));
  sh(officialNode.nodeBin, ['--experimental-sea-config', seaConfig]);

  // 4. Copy the node binary → target exe (or inject both macOS slices).
  const outPath = join(buildDir, outName);
  await rm(outPath, { force: true });

  // 5. postject-inject the SEA blob with the exact lockfile dependency. Never
  // resolve mutable registry state during a release build.
  const postjectPackage = JSON.parse(await readFile(join(root, 'node_modules', 'postject', 'package.json'), 'utf8'));
  const postjectVersion = postjectPackage.version;
  if (typeof postjectVersion !== 'string' || !postjectPackage.bin?.postject) throw new Error('invalid installed postject package');
  const postjectBin = join(root, 'node_modules', 'postject', postjectPackage.bin.postject);
  // Use the pinned package API only on Windows. On older Windows hosts the CLI
  // child can finish PE injection yet terminate its execFileSync caller before
  // mandatory Authenticode signing. macOS/Linux retain the already-qualified
  // CLI path because postject's native API has different process-exit semantics
  // on those platforms.
  const postjectApi = isWin
    ? require(join(root, 'node_modules', 'postject', 'dist', 'api.js'))
    : null;
  if (isWin && typeof postjectApi?.inject !== 'function') throw new Error('invalid installed postject API');
  const seaBlob = isWin ? await readFile(blobPath) : null;
  const inject = async (nodeBin, destination) => {
    await rm(destination, { force: true });
    await copyFile(nodeBin, destination);
    await chmod(destination, 0o755).catch(() => {});
    if (isWin) {
      // Official node.exe is Authenticode-signed. Node's documented SEA flow
      // requires removing that certificate table before postject rewrites the
      // PE, otherwise a later SignTool invocation fails with ERROR_BAD_EXE_FORMAT.
      runWindowsReleaseSigning('Remove', destination);
    }
    if (platform === 'darwin') {
      try { sh('codesign', ['--remove-signature', destination]); } catch { /* unsigned already */ }
    }
    if (isWin) {
      await postjectApi.inject(destination, 'NODE_SEA_BLOB', seaBlob, { sentinelFuse: SEA_FUSE });
    } else {
      const args = [destination, 'NODE_SEA_BLOB', blobPath, '--sentinel-fuse', SEA_FUSE];
      if (platform === 'darwin') args.push('--macho-segment-name', 'NODE_SEA');
      sh(process.execPath, [postjectBin, ...args]);
    }
  };
  if (platform === 'darwin') {
    const slices = [];
    for (const node of officialNodes) {
      const slicePath = join(workDir, `imcodes-node-macos-${node.nodeArchive.includes('-arm64.') ? 'arm64' : 'x64'}`);
      await inject(node.nodeBin, slicePath);
      slices.push(slicePath);
    }
    sh('lipo', ['-create', ...slices, '-output', outPath]);
    runMacosReleaseSigning(outPath);
  } else {
    await inject(officialNode.nodeBin, outPath);
  }

  const buildCommit = process.env.GITHUB_SHA ?? execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  // Copy the platform Computer Use helper as a sidecar artifact when available.
  // It is not injected into the SEA binary: the helper is an independently
  // signed/native executable and should remain replaceable/verifiable.
  if (!compat) sh(process.execPath, [join(root, 'scripts', 'copy-computer-use-helper.mjs'), '--node-exe'], {
    env: {
      ...process.env,
      ...(platform === 'darwin' ? { IMCODES_COMPUTER_USE_HELPER_TARGET_ARCH: 'universal' } : {}),
    },
  });

  const helperSignResult = isWin
    ? runWindowsReleaseSigning(
        'Sign',
        join(buildDir, 'computer-use-helper', 'win32-x64', 'open-computer-use.exe'),
        windowsReleaseSignerSha256,
      )
    : null;

  // Raise the UAC level before signing, never after.
  //
  // The artifact otherwise inherits official node.exe's `asInvoker`, so a
  // double-clicked installer starts unelevated, trips its own Administrator
  // precondition and dies with its console. mt.exe rewrites the resource
  // section and drops the certificate table as a side effect, so doing this
  // after Sign would silently ship an unsigned release; the ordering here is
  // the mitigation. Unlike 'Sign', this runs even without signing credentials,
  // so local developer builds get the same elevation behaviour as CI.
  runWindowsReleaseSigning('Manifest', outPath);

  // postject changes the official node.exe bytes and therefore invalidates its
  // Microsoft signature. Sign the final SEA executable before hashing it into
  // the release manifest. Formal Windows CI always supplies signing config;
  // unsigned local developer builds remain possible when neither is supplied.
  const nodeSignResult = runWindowsReleaseSigning('Sign', outPath, windowsReleaseSignerSha256);

  const helperRelativePath = platform === 'darwin'
    ? 'computer-use-helper/darwin-universal/open-computer-use.app.zip'
    : `computer-use-helper/${platform}-${arch}/open-computer-use${isWin ? '.exe' : ''}`;
  const helperPath = join(buildDir, ...helperRelativePath.split('/'));

  // On macOS the helper archive carries our own application bundle rather than
  // the upstream one, so that permissions are granted to `to.aidesk.app` once
  // instead of to a bundle signed by someone else. It is built HERE, before the
  // manifest is written, because the manifest records the archive's hash: swap
  // the archive afterwards and every consumer rejects the set as tampered with.
  //
  // Only when a release identity is present. An ad-hoc bundle is refused by the
  // runtime's own verifier, so a local build keeps the upstream archive that
  // actually works instead of a replacement that cannot.
  if (platform === 'darwin' && process.env.IMCODES_MACOS_SIGNING_IDENTITY?.trim()) {
    const { buildAideskApp, publishAideskHelperSidecar, AIDESK_APP_NAME } =
      await import('./build-aidesk-app.mjs');
    const appPath = await buildAideskApp({
      outDir: buildDir,
      computerUseArchive: helperPath,
      version: buildVersion,
    });
    publishAideskHelperSidecar({ appPath, sidecarPath: helperPath });
    console.log(`✅ published ${AIDESK_APP_NAME} as the Computer Use helper archive`);
  }

  const manifestPath = `${outPath}${NODE_EXE_MANIFEST_SUFFIX}`;
  const manifest = await createNodeExeManifest({
    artifactPath: outPath,
    os: platform,
    arch: artifactArch,
    nodeVersion: NODE_VERSION,
    nodeArchive: officialNode.nodeArchive,
    nodeArchiveSha256: officialNode.nodeArchiveSha256,
    ...(platform === 'darwin'
      ? {
          nodeArchives: officialNodes.map((node) => ({
            arch: node.nodeArchive.includes('-arm64.') ? 'arm64' : 'x64',
            nodeArchive: node.nodeArchive,
            nodeArchiveSha256: node.nodeArchiveSha256,
          })),
        }
      : {}),
    postjectVersion,
    buildCommit,
    buildVersion,
    ...(!compat ? { helperPath, helperRelativePath } : {}),
    ...(compat ? {
      abiProfile: ABI_PROFILE,
      nodeProvider: compat.provider,
      nodeBinarySha256: await sha256File(officialNode.nodeBin),
      seaBlobSha256: await sha256File(blobPath),
    } : {}),
    ...(isWin && nodeSignResult?.signerSha256
      ? {
          authenticodeSignerSha256: nodeSignResult.signerSha256,
          ...(helperSignResult?.signerSha256 ? { helperAuthenticodeSignerSha256: helperSignResult.signerSha256 } : {}),
          ...(nodeSignResult.signerIdentity ? { authenticodeSignerIdentity: nodeSignResult.signerIdentity } : {}),
        }
      : {}),
  });
  await writeNodeExeManifest(manifest, manifestPath);
  const { size } = await stat(outPath);
  console.log(`\n✅ built ${outName} (${(size / 1048576).toFixed(1)} MB) at ${outPath}`);
  console.log(`✅ wrote verified artifact manifest at ${manifestPath}`);
}

main().catch((err) => { console.error('build failed:', err?.message ?? err); process.exit(1); });
