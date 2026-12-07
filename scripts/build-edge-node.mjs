#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { runCodesignWithTimestampRetry } from './macos-release-signing.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..');

const BUILD_VERSION_RE = /^[0-9]+(?:\.[0-9]+){1,3}(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/;
const SHA256_RE = /^[a-f0-9]{64}$/;

export const EDGE_TARGETS = {
  'linux-x64': {
    fileName: 'imcodes-edge-linux',
    os: 'linux',
    arch: 'x64',
    rustTriples: ['x86_64-unknown-linux-musl'],
    binName: 'imcodes-edge',
  },
  'linux-arm64': {
    fileName: 'imcodes-edge-linux-arm64',
    os: 'linux',
    arch: 'arm64',
    rustTriples: ['aarch64-unknown-linux-musl'],
    binName: 'imcodes-edge',
  },
  macos: {
    fileName: 'imcodes-edge-macos',
    os: 'mac',
    arch: 'universal',
    rustTriples: ['aarch64-apple-darwin', 'x86_64-apple-darwin'],
    binName: 'imcodes-edge',
  },
  'win-x64': {
    fileName: 'imcodes-edge.exe',
    os: 'win',
    arch: 'x64',
    rustTriples: ['x86_64-pc-windows-msvc'],
    binName: 'imcodes-edge.exe',
  },
};

export function detectHostTargetKey() {
  if (process.platform === 'darwin') return 'macos';
  if (process.platform === 'win32') return 'win-x64';
  if (process.arch === 'arm64') return 'linux-arm64';
  return 'linux-x64';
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

function runCargoBuild(triple, rustflagsEnv, buildVersion) {
  const args = ['build', '--release', '-p', 'imcodes-edge', '--target', triple];
  const env = {
    ...process.env,
    IMCODES_BUILD_VERSION: buildVersion,
    CARGO_ENCODED_RUSTFLAGS: rustflagsEnv,
  };
  const res = spawnSync('cargo', args, {
    cwd: REPO_ROOT,
    env,
    stdio: 'inherit',
  });
  if (res.status !== 0) {
    throw new Error(`cargo build failed for ${triple} with exit ${res.status}`);
  }
}

function signAndVerifyWindowsExecutable(exePath, thumbprint, expectedSignerSha256) {
  if (process.platform !== 'win32') {
    throw new Error('Windows Authenticode signing requires a Windows host');
  }
  if (!/^[a-f0-9]{40}$/i.test(thumbprint)) {
    throw new Error('IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT must be SHA-1 hex');
  }
  const systemRoot = process.env.SystemRoot?.trim();
  if (!systemRoot) {
    throw new Error('SystemRoot is required to locate Windows PowerShell');
  }
  execFileSync(
    join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      join(REPO_ROOT, 'scripts', 'windows-sign-release-artifact.ps1'),
      '-Mode',
      'Sign',
      '-ArtifactPath',
      exePath,
      '-CodeSigningCertificateThumbprint',
      thumbprint,
      '-ExpectedSignerSha256',
      expectedSignerSha256,
      '-TimestampUrl',
      process.env.IMCODES_WINDOWS_SIGNING_TIMESTAMP_URL?.trim() || 'http://timestamp.digicert.com',
    ],
    { stdio: 'inherit' },
  );
}

function signAndVerifyMacosExecutable(binPath, signingIdentity) {
  if (process.platform !== 'darwin') {
    throw new Error('macOS code signing requires a macOS host');
  }
  const identity = String(signingIdentity ?? '').trim();
  if (!identity) {
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', binPath], { stdio: 'inherit' });
  } else {
    if (!/^[a-f0-9]{40}$/i.test(identity)) {
      throw new Error('IMCODES_MACOS_SIGNING_IDENTITY must be a SHA-1 fingerprint');
    }
    runCodesignWithTimestampRetry('/usr/bin/codesign', [
      '--force',
      '--timestamp',
      '--options',
      'runtime',
      '--sign',
      identity,
      binPath,
    ]);
  }
  execFileSync('/usr/bin/codesign', ['--verify', '--strict', '--verbose=2', binPath], {
    stdio: 'inherit',
  });
}

export async function buildEdgeArtifact({
  targetKey = detectHostTargetKey(),
  outDir = join(REPO_ROOT, 'dist-node-exe'),
  version,
  smoke = false,
  authenticodeSignerSha256 = process.env.IMCODES_WINDOWS_SIGNING_CERT_SHA256,
  windowsCertThumbprint = process.env.IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT,
  macosSigningIdentity = process.env.IMCODES_MACOS_SIGNING_IDENTITY,
} = {}) {
  const spec = EDGE_TARGETS[targetKey];
  if (!spec) {
    throw new Error(`Unsupported edge build target: ${targetKey}`);
  }
  const pkg = JSON.parse(await readFile(join(REPO_ROOT, 'package.json'), 'utf8'));
  const buildVersion = String(version || process.env.IMCODES_BUILD_VERSION || pkg.version).trim();
  if (!BUILD_VERSION_RE.test(buildVersion)) {
    throw new Error(`Invalid build version: ${buildVersion}`);
  }

  if (spec.os === 'win' && !smoke) {
    if (!windowsCertThumbprint?.trim() || !authenticodeSignerSha256 || !SHA256_RE.test(authenticodeSignerSha256.trim().toLowerCase())) {
      throw new Error(
        'Release win-x64 build requires IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT and valid 64-hex IMCODES_WINDOWS_SIGNING_CERT_SHA256 (pass --smoke only for non-release local smoke artifacts)',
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
  const remapFlags = [
    `--remap-path-prefix=${REPO_ROOT}=/src`,
    ...(cargoHome ? [`--remap-path-prefix=${cargoHome}=/cargo`] : []),
    ...(process.env.CARGO_ENCODED_RUSTFLAGS ? process.env.CARGO_ENCODED_RUSTFLAGS.split('\x1f').filter(Boolean) : []),
  ];
  const encodedRustflags = remapFlags.join('\x1f');

  await mkdir(outDir, { recursive: true });
  const destPath = join(outDir, spec.fileName);

  if (targetKey === 'macos') {
    if (process.platform !== 'darwin') {
      throw new Error('Building Universal 2 imcodes-edge-macos requires macOS host tools (lipo)');
    }
    const slices = [];
    for (const triple of spec.rustTriples) {
      runCargoBuild(triple, encodedRustflags, buildVersion);
      slices.push(join(REPO_ROOT, 'target', triple, 'release', spec.binName));
    }
    execFileSync('lipo', ['-create', ...slices, '-output', destPath], { stdio: 'inherit' });
    const archsOut = execFileSync('lipo', ['-archs', destPath], { encoding: 'utf8' }).trim();
    const archSet = new Set(archsOut.split(/\s+/).filter(Boolean));
    if (!archSet.has('arm64') || !archSet.has('x86_64')) {
      throw new Error(`macOS binary must be Universal 2 (arm64 + x86_64), got: ${archsOut}`);
    }
    signAndVerifyMacosExecutable(destPath, macosSigningIdentity);
  } else {
    const triple = spec.rustTriples[0];
    runCargoBuild(triple, encodedRustflags, buildVersion);
    const builtPath = join(REPO_ROOT, 'target', triple, 'release', spec.binName);
    await copyFile(builtPath, destPath);
    if (spec.os === 'win' && !smoke) {
      signAndVerifyWindowsExecutable(
        destPath,
        windowsCertThumbprint.trim(),
        authenticodeSignerSha256.trim().toLowerCase(),
      );
    }
  }

  // Verify embedded `--version` matches buildVersion whenever executable can run on this host OS
  const hostCanExec =
    (spec.os === 'mac' && process.platform === 'darwin')
    || (spec.os === 'win' && process.platform === 'win32')
    || (spec.os === 'linux' && process.platform === 'linux' && (
      (spec.arch === 'x64' && process.arch === 'x64')
      || (spec.arch === 'arm64' && process.arch === 'arm64')
    ));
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
      abiProfile: 'edge',
      size: st.size,
      sha256,
    };
    await writeFile(smokeMetaPath, `${JSON.stringify(smokeMeta, null, 2)}\n`, 'utf8');
    return { artifactPath: destPath, manifestPath: smokeMetaPath, manifest: smokeMeta };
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
      abiProfile: 'edge',
      size: st.size,
      sha256,
      ...(spec.os === 'win' ? { authenticodeSignerSha256: authenticodeSignerSha256.trim().toLowerCase() } : {}),
    },
  };
  const manifestPath = `${destPath}.manifest.json`;
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { artifactPath: destPath, manifestPath, manifest };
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
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/build-edge-node.mjs [--target linux-x64|linux-arm64|macos|win-x64] [--out-dir DIR] [--version VER] [--smoke]');
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

if (process.argv[1] && resolve(process.argv[1]) === __filename) {
  buildEdgeArtifact(parseCliArgs(process.argv.slice(2)))
    .then(({ artifactPath, manifestPath, manifest }) => {
      console.log(JSON.stringify({ ok: true, artifactPath, manifestPath, size: manifest.artifact?.size ?? manifest.size, sha256: manifest.artifact?.sha256 ?? manifest.sha256 }, null, 2));
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
