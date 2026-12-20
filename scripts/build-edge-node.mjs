#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { chmod, copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import abiProfiles from '../shared/controlled-node-abi-profiles.json' with { type: 'json' };
import macosNodeAppConfig from '../shared/controlled-node-macos-app.json' with { type: 'json' };
import {
  CONTROLLED_NODE_EDGE_TARGETS as edgeTargets,
  canHostExecuteEdgeTarget,
  resolveEdgeScriptHostTarget,
} from './controlled-node-edge-targets.mjs';
import { appendCodesignKeychainArgs, runCodesignWithTimestampRetry } from './macos-release-signing.mjs';
import {
  buildWindowsSigningPsArgs,
  parsePrintedSignerSha256,
  resolveWindowsPowerShellPath,
  resolveWindowsSigningConfig,
} from './windows-signing-config.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..');

const BUILD_VERSION_RE = /^[0-9]+(?:\.[0-9]+){1,3}(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/;
const SHA1_RE = /^[a-f0-9]{40}$/i;
const SHA256_RE = /^[a-f0-9]{64}$/;

export const EDGE_TARGETS = Object.fromEntries(
  Object.values(edgeTargets).map((entry) => [
    entry.buildTargetKey,
    {
      fileName: entry.fileName,
      os: entry.os,
      arch: entry.arch,
      rustTriples: entry.rustTriples,
      binName: entry.binName,
    },
  ]),
);

export function detectHostTargetKey(platform = process.platform, arch = process.arch) {
  return resolveEdgeScriptHostTarget(platform, arch)?.buildTargetKey ?? null;
}

function installedRustTargets() {
  try {
    const out = execFileSync('rustup', ['target', 'list', '--installed'], { encoding: 'utf8' });
    return new Set(
      out
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean),
    );
  } catch {
    return new Set();
  }
}

const FORBIDDEN_WINDOWS_DYNAMIC_CRT_DLL_RE =
  /^(?:vcruntime|msvcp|concrt|vcomp)\d+.*\.dll$/i;

export function buildEncodedRustflagsForTriple(
  triple,
  {
    repoRoot = REPO_ROOT,
    cargoHome = process.env.CARGO_HOME || join(process.env.HOME || '', '.cargo'),
    existingEncodedRustflags = process.env.CARGO_ENCODED_RUSTFLAGS,
    armv7TargetRustflags = process.env.CARGO_TARGET_ARMV7_UNKNOWN_LINUX_MUSLEABIHF_RUSTFLAGS,
  } = {},
) {
  const flags = [
    `--remap-path-prefix=${repoRoot}=/src`,
    ...(cargoHome ? [`--remap-path-prefix=${cargoHome}=/cargo`] : []),
    ...(existingEncodedRustflags ? String(existingEncodedRustflags).split('\x1f').filter(Boolean) : []),
  ];
  if (triple === 'x86_64-pc-windows-msvc') {
    const hasCrtStatic = flags.some((flag, idx) =>
      flag === '-Ctarget-feature=+crt-static'
      || flag.includes('target-feature=+crt-static')
      || (flag === '-C' && flags[idx + 1] === 'target-feature=+crt-static'),
    );
    if (!hasCrtStatic) {
      flags.push('-C', 'target-feature=+crt-static');
    }
  }
  if (triple === edgeTargets.LINUX_ARMV7.rustTriples[0] && armv7TargetRustflags) {
    // CARGO_ENCODED_RUSTFLAGS overrides CARGO_TARGET_*_RUSTFLAGS in Cargo, so preserve
    // zig-musl opt-in `-C link-self-contained=no` explicitly when requested via env.
    const wantsNoSelfContained = String(armv7TargetRustflags).includes('link-self-contained=no');
    const hasNoSelfContained = flags.some((flag, idx) =>
      flag === '-Clink-self-contained=no'
      || flag.includes('link-self-contained=no')
      || (flag === '-C' && flags[idx + 1] === 'link-self-contained=no'),
    );
    if (wantsNoSelfContained && !hasNoSelfContained) {
      flags.push('-C', 'link-self-contained=no');
    }
  }
  return flags.join('\x1f');
}

export function listPeImportDlls(peBytes) {
  const buf = Buffer.isBuffer(peBytes) ? peBytes : Buffer.from(peBytes);
  if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) {
    throw new Error('Invalid PE binary: missing MZ header');
  }
  const eLfanew = buf.readUInt32LE(0x3c);
  if (eLfanew + 24 > buf.length || buf.readUInt32LE(eLfanew) !== 0x00004550) {
    throw new Error('Invalid PE binary: missing PE signature');
  }
  const numberOfSections = buf.readUInt16LE(eLfanew + 6);
  const sizeOfOptionalHeader = buf.readUInt16LE(eLfanew + 20);
  const optOff = eLfanew + 24;
  if (sizeOfOptionalHeader < 2 || optOff + sizeOfOptionalHeader > buf.length) {
    throw new Error('Invalid PE optional header bounds');
  }
  const magic = buf.readUInt16LE(optOff);
  const numRvaOffset = magic === 0x010b ? 92 : magic === 0x020b ? 108 : -1;
  if (numRvaOffset < 0 || numRvaOffset + 4 > sizeOfOptionalHeader) {
    throw new Error(`Unsupported PE optional header magic: 0x${magic.toString(16)}`);
  }
  const numberOfRvaAndSizes = buf.readUInt32LE(optOff + numRvaOffset);
  const dataDirStart = optOff + numRvaOffset + 4;
  const optEnd = optOff + sizeOfOptionalHeader;
  const secStart = optEnd;
  if (secStart + numberOfSections * 40 > buf.length) {
    throw new Error('Invalid PE section table bounds');
  }

  const sections = [];
  for (let i = 0; i < numberOfSections; i += 1) {
    const off = secStart + i * 40;
    sections.push({
      virtualSize: buf.readUInt32LE(off + 8),
      virtualAddress: buf.readUInt32LE(off + 12),
      sizeOfRawData: buf.readUInt32LE(off + 16),
      pointerToRawData: buf.readUInt32LE(off + 20),
    });
  }

  const rvaToOffset = (rva) => {
    if (rva === 0) return null;
    for (const sec of sections) {
      const span = Math.max(sec.virtualSize, sec.sizeOfRawData);
      if (rva >= sec.virtualAddress && rva < sec.virtualAddress + span) {
        const delta = rva - sec.virtualAddress;
        if (delta >= sec.sizeOfRawData) return null;
        const raw = sec.pointerToRawData + delta;
        return raw < buf.length ? raw : null;
      }
    }
    return null;
  };

  const readCStringAtRva = (rva) => {
    const start = rvaToOffset(rva);
    if (start === null) return null;
    const limit = Math.min(buf.length, start + 260);
    let end = start;
    while (end < limit && buf[end] !== 0) end += 1;
    if (end === start) return null;
    return buf.subarray(start, end).toString('utf8');
  };

  const dlls = [];
  const seen = new Set();
  const addDll = (name) => {
    if (!name) return;
    if (!seen.has(name)) {
      seen.add(name);
      dlls.push(name);
    }
  };

  // IMAGE_DIRECTORY_ENTRY_IMPORT (index 1)
  if (numberOfRvaAndSizes > 1 && dataDirStart + 16 <= optEnd) {
    const importRva = buf.readUInt32LE(dataDirStart + 8);
    let off = rvaToOffset(importRva);
    while (off !== null && off + 20 <= buf.length) {
      const oft = buf.readUInt32LE(off);
      const ts = buf.readUInt32LE(off + 4);
      const fwd = buf.readUInt32LE(off + 8);
      const nameRva = buf.readUInt32LE(off + 12);
      const ft = buf.readUInt32LE(off + 16);
      if (oft === 0 && ts === 0 && fwd === 0 && nameRva === 0 && ft === 0) break;
      addDll(readCStringAtRva(nameRva));
      off += 20;
    }
  }

  // IMAGE_DIRECTORY_ENTRY_DELAY_IMPORT (index 13)
  if (numberOfRvaAndSizes > 13 && dataDirStart + 14 * 8 <= optEnd) {
    const delayRva = buf.readUInt32LE(dataDirStart + 13 * 8);
    let off = rvaToOffset(delayRva);
    while (off !== null && off + 32 <= buf.length) {
      const grAttrs = buf.readUInt32LE(off);
      const szName = buf.readUInt32LE(off + 4);
      if (grAttrs === 0 && szName === 0) break;
      if ((grAttrs & 1) !== 0 && szName !== 0) {
        addDll(readCStringAtRva(szName));
      }
      off += 32;
    }
  }

  return dlls;
}

export function assertWindowsBinaryHasNoDynamicCrtImports(peBytes, fileLabel = 'imcodes-edge.exe') {
  const dlls = listPeImportDlls(peBytes);
  const forbidden = dlls.filter((dll) => {
    const base = dll.trim().split(/[\\/]/).pop() ?? dll;
    return FORBIDDEN_WINDOWS_DYNAMIC_CRT_DLL_RE.test(base);
  });
  if (forbidden.length > 0) {
    throw new Error(
      `${fileLabel} unexpectedly imports dynamic MSVC runtime DLL(s): ${forbidden.join(', ')} (expected static CRT via -C target-feature=+crt-static)`,
    );
  }
  return dlls;
}

export function runCargoBuild(
  triple,
  rustflagsEnv,
  buildVersion,
  { spawnImpl = spawn, cargoBin = 'cargo', cwd = REPO_ROOT } = {},
) {
  const args = ['build', '--release', '-p', 'imcodes-edge', '--target', triple];
  const env = {
    ...process.env,
    IMCODES_BUILD_VERSION: buildVersion,
    CARGO_ENCODED_RUSTFLAGS: rustflagsEnv,
    ...(triple === edgeTargets.LINUX_ARMV7.rustTriples[0]
      ? {
          CC_armv7_unknown_linux_musleabihf: process.env.CC_armv7_unknown_linux_musleabihf || 'arm-linux-gnueabihf-gcc',
          AR_armv7_unknown_linux_musleabihf: process.env.AR_armv7_unknown_linux_musleabihf || 'arm-linux-gnueabihf-ar',
          CARGO_TARGET_ARMV7_UNKNOWN_LINUX_MUSLEABIHF_LINKER:
            process.env.CARGO_TARGET_ARMV7_UNKNOWN_LINUX_MUSLEABIHF_LINKER || 'arm-linux-gnueabihf-gcc',
        }
      : {}),
  };
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let child;
    try {
      child = spawnImpl(cargoBin, args, {
        cwd,
        env,
        stdio: 'inherit',
      });
    } catch (err) {
      rejectPromise(err);
      return;
    }
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      rejectPromise(err);
    });
    child.once('close', (code, signal) => {
      if (settled) return;
      settled = true;
      if (code === 0) {
        resolvePromise();
        return;
      }
      rejectPromise(new Error(`cargo build failed for ${triple} with exit ${code ?? signal}`));
    });
  });
}

function signAndVerifyWindowsExecutable(exePath, signingConfig) {
  if (process.platform !== 'win32') {
    throw new Error('Windows Authenticode signing requires a Windows host');
  }
  const ps = resolveWindowsPowerShellPath(process.env);
  const out = execFileSync(
    ps,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      join(REPO_ROOT, 'scripts', 'windows-sign-release-artifact.ps1'),
      ...buildWindowsSigningPsArgs({
        mode: 'Sign',
        artifactPath: exePath,
        config: signingConfig,
        printSignerSha256: true,
      }),
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
  );
  if (out) process.stdout.write(out);
  const signerSha256 = parsePrintedSignerSha256(out);
  return {
    authenticodeSignerSha256: signerSha256,
    ...(signingConfig.mode === 'azure' ? { authenticodeSignerIdentity: signingConfig.publisherId } : {}),
  };
}

function signAndVerifyMacosExecutable(
  binPath,
  signingIdentity,
  { smoke = false, keychainPath = process.env.IMCODES_MACOS_KEYCHAIN_PATH } = {},
) {
  if (process.platform !== 'darwin') {
    throw new Error('macOS code signing requires a macOS host');
  }
  const identity = String(signingIdentity ?? '').trim();
  if (!identity) {
    if (!smoke) {
      throw new Error('Release macos build requires valid 40-hex IMCODES_MACOS_SIGNING_IDENTITY');
    }
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', binPath], { stdio: 'inherit' });
  } else {
    if (!SHA1_RE.test(identity)) {
      throw new Error('IMCODES_MACOS_SIGNING_IDENTITY must be a SHA-1 fingerprint');
    }
    runCodesignWithTimestampRetry(
      '/usr/bin/codesign',
      appendCodesignKeychainArgs([
        '--force',
        '--timestamp',
        '--options',
        'runtime',
        '--sign',
        identity,
        binPath,
      ], keychainPath),
      {},
      { keychainPath: keychainPath ?? '' },
    );
  }
  execFileSync('/usr/bin/codesign', ['--verify', '--strict', '--verbose=2', binPath], {
    stdio: 'inherit',
  });
}

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export function renderMacosNodeAppInfoPlist(
  version,
  minimumSystemVersion = macosNodeAppConfig.minimumSystemVersion,
) {
  const cleanVersion = String(version ?? '').trim();
  if (!BUILD_VERSION_RE.test(cleanVersion)) {
    throw new Error(`Invalid build version for macOS app Info.plist: ${cleanVersion}`);
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>${escapeXml(macosNodeAppConfig.bundleIdentifier)}</string>
  <key>CFBundleName</key>
  <string>${escapeXml(macosNodeAppConfig.bundleName)}</string>
  <key>CFBundleDisplayName</key>
  <string>${escapeXml(macosNodeAppConfig.displayName)}</string>
  <key>CFBundleExecutable</key>
  <string>${escapeXml(macosNodeAppConfig.executableName)}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>LSUIElement</key>
  <true/>
  <key>CFBundleShortVersionString</key>
  <string>${escapeXml(cleanVersion)}</string>
  <key>CFBundleVersion</key>
  <string>${escapeXml(cleanVersion)}</string>
  <key>LSMinimumSystemVersion</key>
  <string>${escapeXml(minimumSystemVersion)}</string>
</dict>
</plist>
`;
}

export async function packageMacosNodeAppArchive({
  outDir = join(REPO_ROOT, 'dist-node-exe'),
  version,
  smoke = false,
} = {}) {
  if (process.platform !== 'darwin') {
    throw new Error('Packaging IM.codes Node.app archive requires macOS host tools (ditto/codesign)');
  }
  const bundlePath = join(outDir, macosNodeAppConfig.macosAppName);
  const exePath = join(bundlePath, 'Contents', 'MacOS', macosNodeAppConfig.executableName);
  const archivePath = join(outDir, macosNodeAppConfig.appArchiveFilename);
  const manifestPath = join(outDir, macosNodeAppConfig.appManifestFilename);

  let resolvedVersion = typeof version === 'string' && version.trim() ? version.trim() : undefined;
  if (!resolvedVersion) {
    try {
      const existingManifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      if (typeof existingManifest?.build?.version === 'string' && existingManifest.build.version.trim()) {
        resolvedVersion = existingManifest.build.version.trim();
      }
    } catch {
      // Fallback below
    }
  }
  if (!resolvedVersion) {
    const pkg = JSON.parse(await readFile(join(REPO_ROOT, 'package.json'), 'utf8'));
    resolvedVersion = String(process.env.IMCODES_BUILD_VERSION || pkg.version).trim();
  }
  if (!BUILD_VERSION_RE.test(resolvedVersion)) {
    throw new Error(`Invalid build version: ${resolvedVersion}`);
  }

  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=2', bundlePath], {
    stdio: 'inherit',
  });
  const reportedVersion = execFileSync(exePath, ['--version'], { encoding: 'utf8' }).trim();
  if (reportedVersion !== resolvedVersion) {
    throw new Error(`Built app binary --version (${reportedVersion}) !== expected buildVersion (${resolvedVersion})`);
  }

  await rm(archivePath, { force: true });
  execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', bundlePath, archivePath], {
    stdio: 'inherit',
  });

  const [zipBytes, exeBytes, zipStat] = await Promise.all([
    readFile(archivePath),
    readFile(exePath),
    stat(archivePath),
  ]);
  const sha256 = createHash('sha256').update(zipBytes).digest('hex');
  const executableSha256 = createHash('sha256').update(exeBytes).digest('hex');

  if (smoke) {
    const smokeMetaPath = `${archivePath}.smoke.json`;
    const smokeMeta = {
      smokeOnly: true,
      fileName: macosNodeAppConfig.appArchiveFilename,
      version: resolvedVersion,
      os: 'mac',
      arch: 'universal',
      abiProfile: 'edge',
      bundleName: macosNodeAppConfig.macosAppName,
      bundleIdentifier: macosNodeAppConfig.bundleIdentifier,
      bundleExecutable: macosNodeAppConfig.executableName,
      size: zipStat.size,
      sha256,
      executableSha256,
    };
    await writeFile(smokeMetaPath, `${JSON.stringify(smokeMeta, null, 2)}\n`, 'utf8');
    return { bundlePath, archivePath, manifestPath: smokeMetaPath, manifest: smokeMeta };
  }

  const manifest = {
    schemaVersion: 1,
    build: {
      version: resolvedVersion,
    },
    artifact: {
      fileName: macosNodeAppConfig.appArchiveFilename,
      os: 'mac',
      arch: 'universal',
      abiProfile: 'edge',
      bundleName: macosNodeAppConfig.macosAppName,
      bundleIdentifier: macosNodeAppConfig.bundleIdentifier,
      bundleExecutable: macosNodeAppConfig.executableName,
      size: zipStat.size,
      sha256,
      executableSha256,
    },
  };
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { bundlePath, archivePath, manifestPath, manifest };
}

export async function assembleAndSignMacosNodeAppBundle({
  universalBinaryPath,
  outDir = join(REPO_ROOT, 'dist-node-exe'),
  version,
  macosSigningIdentity = process.env.IMCODES_MACOS_SIGNING_IDENTITY,
  keychainPath = process.env.IMCODES_MACOS_KEYCHAIN_PATH,
  smoke = false,
}) {
  if (process.platform !== 'darwin') {
    throw new Error('Building IM.codes Node.app requires macOS host tools');
  }
  const bundlePath = join(outDir, macosNodeAppConfig.macosAppName);
  const contentsDir = join(bundlePath, 'Contents');
  const macosDir = join(contentsDir, 'MacOS');
  const exePath = join(macosDir, macosNodeAppConfig.executableName);
  await rm(bundlePath, { recursive: true, force: true });
  await mkdir(macosDir, { recursive: true });
  await writeFile(
    join(contentsDir, 'Info.plist'),
    renderMacosNodeAppInfoPlist(version),
    'utf8',
  );
  await copyFile(universalBinaryPath, exePath);
  await chmod(exePath, 0o755);

  const identity = String(macosSigningIdentity ?? '').trim();
  if (!identity) {
    if (!smoke) {
      throw new Error('Release macos build requires valid 40-hex IMCODES_MACOS_SIGNING_IDENTITY');
    }
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', exePath], { stdio: 'inherit' });
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', bundlePath], { stdio: 'inherit' });
  } else {
    if (!SHA1_RE.test(identity)) {
      throw new Error('IMCODES_MACOS_SIGNING_IDENTITY must be a SHA-1 fingerprint');
    }
    for (const target of [exePath, bundlePath]) {
      runCodesignWithTimestampRetry(
        '/usr/bin/codesign',
        appendCodesignKeychainArgs([
          '--force',
          '--timestamp',
          '--options',
          'runtime',
          '--sign',
          identity,
          target,
        ], keychainPath),
        {},
        { keychainPath: keychainPath ?? '' },
      );
    }
  }
  return packageMacosNodeAppArchive({ outDir, version, smoke });
}

export async function buildEdgeArtifact({
  targetKey = detectHostTargetKey(),
  outDir = join(REPO_ROOT, 'dist-node-exe'),
  version,
  smoke = false,
  authenticodeSignerSha256,
  windowsCertThumbprint,
  macosSigningIdentity = process.env.IMCODES_MACOS_SIGNING_IDENTITY,
  signingEnv = process.env,
} = {}) {
  if (!targetKey) {
    throw new Error(`Unsupported edge build host: ${process.platform}/${process.arch}`);
  }
  const spec = EDGE_TARGETS[targetKey];
  if (!spec) {
    throw new Error(`Unsupported edge build target: ${targetKey}`);
  }
  const pkg = JSON.parse(await readFile(join(REPO_ROOT, 'package.json'), 'utf8'));
  const buildVersion = String(version || process.env.IMCODES_BUILD_VERSION || pkg.version).trim();
  if (!BUILD_VERSION_RE.test(buildVersion)) {
    throw new Error(`Invalid build version: ${buildVersion}`);
  }

  let windowsSigningConfig = null;
  if (spec.os === 'win' && !smoke) {
    windowsSigningConfig = resolveWindowsSigningConfig(signingEnv, {
      requireSigning: true,
      ...(windowsCertThumbprint !== undefined ? { signingThumbprint: windowsCertThumbprint } : {}),
      ...(authenticodeSignerSha256 !== undefined ? { expectedSignerSha256: authenticodeSignerSha256 } : {}),
      missingSigningErrorMessage:
        'Release win-x64 build requires Azure Artifact Signing or paired IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT and IMCODES_WINDOWS_SIGNING_CERT_SHA256 (pass --smoke only for non-release local smoke artifacts)',
    });
  }
  if (spec.os === 'mac' && !smoke) {
    const macIdentity = String(macosSigningIdentity ?? '').trim();
    if (!SHA1_RE.test(macIdentity)) {
      throw new Error(
        'Release macos build requires valid 40-hex IMCODES_MACOS_SIGNING_IDENTITY (pass --smoke only for non-release local smoke artifacts)',
      );
    }
  }

  const installed = installedRustTargets();
  for (const requiredTriple of spec.rustTriples) {
    if (!installed.has(requiredTriple)) {
      throw new Error(
        `Missing required Rust target ${requiredTriple} for ${targetKey} (run: rustup target add ${requiredTriple})`,
      );
    }
  }

  const cargoHome = process.env.CARGO_HOME || join(process.env.HOME || '', '.cargo');

  await mkdir(outDir, { recursive: true });
  const destPath = join(outDir, spec.fileName);
  let winSignResult = null;

  if (targetKey === 'macos') {
    if (process.platform !== 'darwin') {
      throw new Error('Building Universal 2 imcodes-edge-macos requires macOS host tools (lipo)');
    }
    const slices = [];
    for (const triple of spec.rustTriples) {
      const encodedRustflags = buildEncodedRustflagsForTriple(triple, {
        repoRoot: REPO_ROOT,
        cargoHome,
        existingEncodedRustflags: process.env.CARGO_ENCODED_RUSTFLAGS,
      });
      await runCargoBuild(triple, encodedRustflags, buildVersion);
      slices.push(join(REPO_ROOT, 'target', triple, 'release', spec.binName));
    }
    execFileSync('lipo', ['-create', ...slices, '-output', destPath], { stdio: 'inherit' });
    const archsOut = execFileSync('lipo', ['-archs', destPath], { encoding: 'utf8' }).trim();
    const archSet = new Set(archsOut.split(/\s+/).filter(Boolean));
    if (!archSet.has('arm64') || !archSet.has('x86_64')) {
      throw new Error(`macOS binary must be Universal 2 (arm64 + x86_64), got: ${archsOut}`);
    }
    signAndVerifyMacosExecutable(destPath, macosSigningIdentity, {
      smoke,
      keychainPath: signingEnv?.IMCODES_MACOS_KEYCHAIN_PATH ?? process.env.IMCODES_MACOS_KEYCHAIN_PATH,
    });
  } else {
    const triple = spec.rustTriples[0];
    const encodedRustflags = buildEncodedRustflagsForTriple(triple, {
      repoRoot: REPO_ROOT,
      cargoHome,
      existingEncodedRustflags: process.env.CARGO_ENCODED_RUSTFLAGS,
    });
    await runCargoBuild(triple, encodedRustflags, buildVersion);
    const builtPath = join(REPO_ROOT, 'target', triple, 'release', spec.binName);
    await copyFile(builtPath, destPath);
    if (spec.os === 'win') {
      const peBytes = await readFile(destPath);
      assertWindowsBinaryHasNoDynamicCrtImports(peBytes, spec.fileName);
    }
    if (spec.os === 'win' && !smoke) {
      winSignResult = signAndVerifyWindowsExecutable(destPath, windowsSigningConfig);
    }
  }

  // Verify embedded `--version` matches buildVersion whenever executable can run on this host OS
  const hostCanExec = canHostExecuteEdgeTarget(spec);
  if (hostCanExec) {
    const reportedVersion = execFileSync(destPath, ['--version'], { encoding: 'utf8' }).trim();
    if (reportedVersion !== buildVersion) {
      throw new Error(`Built binary --version (${reportedVersion}) !== expected buildVersion (${buildVersion})`);
    }
  }

  const bytes = await readFile(destPath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const st = await stat(destPath);

    if (smoke) {
    const smokeMetaPath = `${destPath}.smoke.json`;
    const smokeMeta = {
      smokeOnly: true,
      fileName: spec.fileName,
      version: buildVersion,
      os: spec.os,
      arch: spec.arch,
      abiProfile: abiProfiles.EDGE.id,
      size: st.size,
      sha256,
    };
    await writeFile(smokeMetaPath, `${JSON.stringify(smokeMeta, null, 2)}\n`, 'utf8');
    let macosApp = null;
    if (targetKey === 'macos') {
      macosApp = await assembleAndSignMacosNodeAppBundle({
        universalBinaryPath: destPath,
        outDir,
        version: buildVersion,
        macosSigningIdentity,
        keychainPath: signingEnv?.IMCODES_MACOS_KEYCHAIN_PATH ?? process.env.IMCODES_MACOS_KEYCHAIN_PATH,
        smoke: true,
      });
    }
    return { artifactPath: destPath, manifestPath: smokeMetaPath, manifest: smokeMeta, ...(macosApp ? { macosApp } : {}) };
  }

  const manifest = {
    schemaVersion: 1,
    build: {
      version: buildVersion,
    },
    artifact: {
      fileName: spec.fileName,
      os: spec.os,
      arch: spec.arch,
      abiProfile: abiProfiles.EDGE.id,
      size: st.size,
      sha256,
      ...(winSignResult ? winSignResult : {}),
    },
  };
  const manifestPath = `${destPath}.manifest.json`;
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  let macosApp = null;
  if (targetKey === 'macos') {
    macosApp = await assembleAndSignMacosNodeAppBundle({
      universalBinaryPath: destPath,
      outDir,
      version: buildVersion,
      macosSigningIdentity,
      keychainPath: signingEnv?.IMCODES_MACOS_KEYCHAIN_PATH ?? process.env.IMCODES_MACOS_KEYCHAIN_PATH,
      smoke,
    });
  }
  return { artifactPath: destPath, manifestPath, manifest, ...(macosApp ? { macosApp } : {}) };
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--target' && i + 1 < argv.length) {
      opts.targetKey = argv[++i];
    } else if (arg === '--out-dir' && i + 1 < argv.length) {
      opts.outDir = resolve(argv[++i]);
    } else if (arg === '--version' && i + 1 < argv.length) {
      opts.version = argv[++i];
    } else if (arg === '--authenticode-signer-sha256' && i + 1 < argv.length) {
      opts.authenticodeSignerSha256 = argv[++i];
    } else if (arg === '--smoke') {
      opts.smoke = true;
    } else if (arg === '--refresh-macos-app-archive') {
      opts.refreshMacosAppArchive = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: node scripts/build-edge-node.mjs [--target ${Object.keys(EDGE_TARGETS).join('|')}] [--out-dir DIR] [--version VER] [--smoke] [--refresh-macos-app-archive]`);
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

if (process.argv[1] && resolve(process.argv[1]) === __filename) {
  const cliOpts = parseCliArgs(process.argv.slice(2));
  const runPromise = cliOpts.refreshMacosAppArchive
    ? packageMacosNodeAppArchive(cliOpts).then(({ archivePath, manifestPath, manifest }) => ({
        artifactPath: archivePath,
        manifestPath,
        manifest,
      }))
    : buildEdgeArtifact(cliOpts);
  runPromise
    .then(({ artifactPath, manifestPath, manifest }) => {
      console.log(JSON.stringify({ ok: true, artifactPath, manifestPath, size: manifest.artifact?.size ?? manifest.size, sha256: manifest.artifact?.sha256 ?? manifest.sha256 }, null, 2));
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
