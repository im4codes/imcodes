#!/usr/bin/env node
/**
 * Build and verify IM.codes PC App V1 distributables (`docs/pc.v1.app.md` Phase D):
 *   - macOS `.app` + `.dmg` bundling `imcodes` SEA + universal `bin/tmux` + `terminfo/` + `licenses/`
 *   - Windows `.exe` (NSIS) bundling `imcodes.exe` SEA
 *
 * Usage:
 *   node scripts/build-pc-app.mjs [--platform darwin|win32] [--arch arm64|x64|universal]
 *     [--version <semver>] [--node-exe <path>] [--tmux-dir <dir>] [--out-dir <dir>]
 *     [--stage-dir <dir>] [--require-sign] [--require-notarize] [--require-mlx] [--require-win-asr] [--skip-build]
 *   node scripts/build-pc-app.mjs --verify-only --app-path <IM.codes.app> [--require-notarize] [--require-mlx]
 *   node scripts/build-pc-app.mjs --verify-only --win-dir <win-unpacked> [--installer-exe <setup.exe>] [--require-win-asr]
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  copyFileSync,
  cpSync,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import {
  buildMacosBundledTmux,
  validateBundledTmuxLayout,
  verifyBundledTmux,
} from './build-macos-bundled-tmux.mjs';
import {
  createPcAppElectronBuilderConfig,
  PC_APP_BUNDLE_ID,
  PC_APP_DIR,
  PC_APP_PRODUCT_NAME,
  resolveMacosSigningOptions,
} from '../apps/pc-app/electron-builder.config.mjs';
import {
  injectPreloadGlobalVoiceChannels,
  injectPreloadLocalAutomationChannels,
  injectPreloadScreenCaptureChannels,
  writeLocaleServersIni,
  writePcAppBuildConfig,
  writeWindowsEdgeInstallPs1,
} from '../apps/pc-app/scripts/write-build-config.mjs';
import { buildWindowsSigningPsArgs, resolveWindowsSigningConfig } from './windows-signing-config.mjs';
import {
  appendCodesignKeychainArgs,
  notarizeAndStaple,
  resolveMacosReleaseKeychainPath,
  runCodesignWithTimestampRetry,
  selectDeveloperIdSigningIdentity,
  signInstallerPackage,
  stripMacosMetadataFiles,
} from './macos-release-signing.mjs';
import {
  extractArchiveToDir,
  parseDaemonRuntimeTarget,
  removeDirForceSync,
  resolvePlatformCommand,
} from './daemon-runtime-artifacts.mjs';
import { collectWindowsSignablePeFiles } from './build-daemon-runtime.mjs';
import {
  REQUIRED_WIN_CRT_DLLS,
  collectRequiredWinCrtDlls,
  inspectRegularFile,
  isDisallowedWinRuntimeDll,
  readPeMachine,
  resolveWinVcRedistDirs,
} from './windows-crt-collector.mjs';
export {
  REQUIRED_WIN_CRT_DLLS,
  collectRequiredWinCrtDlls,
  readPeMachine,
  resolveWinVcRedistDirs,
};
import { getOpenCodeBundleRelativePath } from '../shared/opencode-cli.ts';
import { normalizeNodeExeBuildVersion } from './node-exe-artifacts.mjs';
import { computeBundledArtifactsHash } from './pc-app-shell-hash.mjs';
import edgeTargets from '../shared/controlled-node-edge-targets.json' with { type: 'json' };
import macosNodeAppConfig from '../shared/controlled-node-macos-app.json' with { type: 'json' };
import {
  CONTROLLED_NODE_ARTIFACT_ASSETS,
  CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_FILENAME,
  CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_SCHEMA_VERSION,
  controlledNodeReleaseArtifactEntryKey,
} from '../shared/controlled-node-release-manifest.ts';
import { CONTROLLED_NODE_ABI_EDGE } from '../shared/controlled-node-abi.ts';
import {
  DAEMON_R2_CHANNEL_DEV,
  DAEMON_R2_CHANNEL_MASTER,
  DEFAULT_DAEMON_R2_BASE_URL,
  resolveControlledNodeR2ChannelBaseUrl,
} from '../shared/daemon-r2-package.ts';
import { parseImcodesVersion } from '../shared/imcodes-version.ts';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(SCRIPT_DIR, '..');
export const MACOS_CODESIGN_RETRY_SHIM_SCRIPT = join(SCRIPT_DIR, 'macos-codesign-retry-shim.mjs');
export const DEFAULT_DARWIN_SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
export const DEFAULT_NODE_EXE_DIR = join(REPO_ROOT, 'dist-node-exe');
export const DEFAULT_TMUX_DIR = join(DEFAULT_NODE_EXE_DIR, 'bundled-tmux-macos');
export const DEFAULT_SPEECH_SWIFT_SRC = join(PC_APP_DIR, 'native', 'imcodes-speech.swift');
export const DEFAULT_VISION_OCR_SWIFT_SRC = join(
  dirname(dirname(PC_APP_DIR)),
  'crates',
  'imcodes-local-automation',
  'native',
  'imcodes-vision-ocr.swift',
);
export const DEFAULT_SPEECH_MLX_PKG_DIR = join(PC_APP_DIR, 'native', 'qwen3-asr');
export const DEFAULT_SPEECH_BIN_DIR = join(DEFAULT_NODE_EXE_DIR, 'speech-helper-macos');
export const DEFAULT_WIN_SPEECH_SRC_DIR = join(PC_APP_DIR, 'native', 'win');
export const DEFAULT_WIN_SPEECH_BIN_DIR = join(DEFAULT_NODE_EXE_DIR, 'speech-helper-win');
export const DEFAULT_LINUX_SPEECH_SRC_DIR = join(PC_APP_DIR, 'native', 'linux');
export const DEFAULT_LINUX_SPEECH_BIN_DIR = join(DEFAULT_NODE_EXE_DIR, 'speech-helper-linux');
export const DEFAULT_STAGE_ROOT = join(REPO_ROOT, '.pc-app-stage');
export const DEFAULT_PC_APP_OUT_DIR = join(PC_APP_DIR, 'release');

export function parseBuildPcAppArgs(
  argv = process.argv.slice(2),
  { platform = process.platform, hostArch = process.arch } = {},
) {
  const platformDefault = platform === 'win32' ? 'win32' : 'darwin';
  const opts = {
    platform: platformDefault,
    arch: '',
    archExplicit: false,
    version: process.env.IMCODES_BUILD_VERSION?.trim() || '',
    nodeExe: '',
    daemonRuntimeDir: '',
    daemonRuntimeX64Dir: '',
    edgeNodeExe: '',
    edgeNodeApp: '',
    localAutomationBin: '',
    visionOcrBin: '',
    tmuxDir: '',
    outDir: DEFAULT_PC_APP_OUT_DIR,
    stageDir: '',
    appPath: '',
    winDir: '',
    linuxDir: '',
    installerExe: '',
    channel: '',
    r2Prefix: process.env.CONTROLLED_NODE_ARTIFACT_R2_PREFIX?.trim() || process.env.R2_PREFIX?.trim() || '',
    r2BaseUrl: process.env.CONTROLLED_NODE_ARTIFACT_R2_BASE_URL?.trim() || '',
    manifestFile: '',
    fetchEdge: false,
    fetchDaemonRuntime: false,
    allowBareEdgeNode: false,
    requireDaemonRuntime: false,
    requireEdgeNode: false,
    requireLocalAutomation: false,
    requireSign: false,
    requireNotarize: false,
    requireMlx: false,
    requireWinAsr: false,
    skipBuild: false,
    verifyOnly: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--platform' && argv[i + 1]) {
      opts.platform = String(argv[++i]).trim();
    } else if (arg === '--arch' && argv[i + 1]) {
      opts.arch = String(argv[++i]).trim();
      opts.archExplicit = true;
    } else if (arg === '--version' && argv[i + 1]) {
      opts.version = String(argv[++i]).trim();
    } else if (arg === '--node-exe' && argv[i + 1]) {
      opts.nodeExe = resolve(argv[++i]);
    } else if (arg === '--daemon-runtime-dir' && argv[i + 1]) {
      opts.daemonRuntimeDir = resolve(argv[++i]);
    } else if (arg === '--daemon-runtime-x64-dir' && argv[i + 1]) {
      opts.daemonRuntimeX64Dir = resolve(argv[++i]);
    } else if (arg === '--edge-node-exe' && argv[i + 1]) {
      opts.edgeNodeExe = resolve(argv[++i]);
    } else if (arg === '--edge-node-app' && argv[i + 1]) {
      opts.edgeNodeApp = resolve(argv[++i]);
    } else if (arg === '--local-automation-bin' && argv[i + 1]) {
      opts.localAutomationBin = resolve(argv[++i]);
    } else if (arg === '--vision-ocr-bin' && argv[i + 1]) {
      opts.visionOcrBin = resolve(argv[++i]);
    } else if (arg === '--channel' && argv[i + 1]) {
      opts.channel = String(argv[++i]).trim();
    } else if (arg === '--r2-prefix' && argv[i + 1] !== undefined) {
      opts.r2Prefix = String(argv[++i]).trim();
    } else if (arg === '--r2-base-url' && argv[i + 1]) {
      opts.r2BaseUrl = String(argv[++i]).trim();
    } else if (arg === '--manifest-file' && argv[i + 1]) {
      opts.manifestFile = resolve(argv[++i]);
    } else if (arg === '--fetch-edge') {
      opts.fetchEdge = true;
    } else if (arg === '--fetch-daemon-runtime') {
      opts.fetchDaemonRuntime = true;
    } else if (arg === '--allow-bare-edge-node') {
      opts.allowBareEdgeNode = true;
    } else if (arg === '--tmux-dir' && argv[i + 1]) {
      opts.tmuxDir = resolve(argv[++i]);
    } else if (arg === '--out-dir' && argv[i + 1]) {
      opts.outDir = resolve(argv[++i]);
    } else if (arg === '--stage-dir' && argv[i + 1]) {
      opts.stageDir = resolve(argv[++i]);
    } else if (arg === '--app-path' && argv[i + 1]) {
      opts.appPath = resolve(argv[++i]);
    } else if (arg === '--win-dir' && argv[i + 1]) {
      opts.winDir = resolve(argv[++i]);
    } else if (arg === '--linux-dir' && argv[i + 1]) {
      opts.linuxDir = resolve(argv[++i]);
    } else if (arg === '--installer-exe' && argv[i + 1]) {
      opts.installerExe = resolve(argv[++i]);
    } else if (arg === '--require-daemon-runtime') {
      opts.requireDaemonRuntime = true;
    } else if (arg === '--require-edge-node') {
      opts.requireEdgeNode = true;
    } else if (arg === '--require-local-automation') {
      opts.requireLocalAutomation = true;
    } else if (arg === '--require-sign') {
      opts.requireSign = true;
    } else if (arg === '--require-notarize') {
      opts.requireNotarize = true;
      opts.requireSign = true;
    } else if (arg === '--require-mlx') {
      opts.requireMlx = true;
    } else if (arg === '--require-win-asr') {
      opts.requireWinAsr = true;
    } else if (arg === '--skip-build') {
      opts.skipBuild = true;
    } else if (arg === '--verify-only') {
      opts.verifyOnly = true;
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  if (opts.platform !== 'darwin' && opts.platform !== 'win32' && opts.platform !== 'linux') {
    throw new Error(`Unsupported pc-app target platform: ${opts.platform} (expected darwin, win32, or linux)`);
  }
  if (!opts.arch) {
    opts.arch = opts.platform === 'win32'
      ? 'x64'
      : opts.platform === 'linux'
        ? (hostArch === 'arm64' ? 'arm64' : 'x64')
        : (hostArch === 'arm64' ? 'arm64' : 'x64');
  }
  if (!opts.stageDir) {
    opts.stageDir = join(DEFAULT_STAGE_ROOT, opts.platform);
  }
  if ((opts.requireSign || opts.requireNotarize) && opts.allowBareEdgeNode) {
    throw new Error('--allow-bare-edge-node cannot be combined with --require-sign or --require-notarize');
  }
  if (opts.fetchEdge && opts.fetchDaemonRuntime) {
    throw new Error('--fetch-edge cannot be combined with --fetch-daemon-runtime');
  }
  return opts;
}

/**
 * Strip `IMCODES_REQUIRE_COMPUTER_USE_HELPER` per `docs/pc.v1.app.md` §6.2 so
 * PC App V1 builds do not fail when optional OCU helper assets are absent.
 */
export function buildPcAppNodeExeEnv(baseEnv = process.env) {
  const nextEnv = { ...baseEnv };
  delete nextEnv.IMCODES_REQUIRE_COMPUTER_USE_HELPER;
  return nextEnv;
}

/**
 * Resolve the unpacked `.app` directory produced by electron-builder for a macOS arch.
 */
export function resolveElectronBuilderMacAppPath(outDir, arch, productName = 'IM.codes') {
  const subdir = arch === 'x64' ? 'mac' : `mac-${arch}`;
  return join(resolve(outDir), subdir, `${productName}.app`);
}

const MACOS_SPEECH_HELPER_IDENTIFIER = 'codes.im.pc';

function hasDeveloperIdSigningEnv(env = process.env) {
  return resolveMacosSigningOptions(env).mode !== 'ad-hoc'
    || Boolean(env.MACOS_CODESIGN_IDENTITY?.trim());
}

function adHocSignMacosSpeechHelper(execFn, binPath) {
  try {
    execFn('codesign', ['--force', '--sign', '-', '-i', MACOS_SPEECH_HELPER_IDENTIFIER, binPath], {
      stdio: 'pipe',
    });
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      return;
    }
    throw err;
  }
}

/**
 * Re-sign `Contents/Resources/imcodes-speech` with `Identifier=codes.im.pc` and re-seal the outer
 * ad-hoc `.app` bundle after `electron-builder` overwrites extraResources with a hashed identifier.
 * Skipped when Developer ID signing (`IMCODES_MACOS_SIGNING_IDENTITY`/`CSC_NAME`/`CSC_LINK`/
 * `MACOS_CODESIGN_IDENTITY`) is active.
 */
export function resealMacosAppSpeechHelper(
  appPath,
  {
    env = process.env,
    execFn = execFileSync,
  } = {},
) {
  if (hasDeveloperIdSigningEnv(env)) {
    return { resealed: false, reason: 'developer_id_signing' };
  }
  const absApp = resolve(appPath);
  const speechBin = join(absApp, 'Contents', 'Resources', 'imcodes-speech');
  if (!existsSync(speechBin)) {
    return { resealed: false, reason: 'speech_helper_missing' };
  }
  execFn('codesign', ['--force', '--sign', '-', '-i', MACOS_SPEECH_HELPER_IDENTIFIER, speechBin], {
    stdio: 'pipe',
  });
  execFn('codesign', ['--force', '--sign', '-', absApp], {
    stdio: 'pipe',
  });
  return { resealed: true, speechBin, identifier: MACOS_SPEECH_HELPER_IDENTIFIER };
}

/**
 * Compile `apps/pc-app/native/imcodes-speech.swift` into a macOS binary (`universal`, `arm64`, or `x64`).
 */
export function buildMacosSpeechHelper({
  srcPath = DEFAULT_SPEECH_SWIFT_SRC,
  outPath = join(DEFAULT_SPEECH_BIN_DIR, 'imcodes-speech'),
  arch = 'universal',
  execFn = execFileSync,
} = {}) {
  if (!existsSync(srcPath)) {
    throw new Error(`Swift speech helper source missing at ${srcPath}`);
  }
  const absOut = resolve(outPath);
  mkdirSync(dirname(absOut), { recursive: true });
  const targetArchs = arch === 'universal'
    ? ['arm64', 'x86_64']
    : [arch === 'x64' ? 'x86_64' : 'arm64'];
  const frameworkArgs = ['-framework', 'Cocoa', '-framework', 'CoreGraphics', '-framework', 'ApplicationServices', '-framework', 'IOKit'];
  if (targetArchs.length === 1) {
    execFn('swiftc', ['-O', '-target', `${targetArchs[0]}-apple-macosx12.0`, ...frameworkArgs, srcPath, '-o', absOut], {
      stdio: 'inherit',
    });
    chmodSync(absOut, 0o755);
    adHocSignMacosSpeechHelper(execFn, absOut);
    return absOut;
  }
  const workDir = mkdtempSync(join(tmpdir(), 'imcodes-speech-build-'));
  try {
    const thinBins = targetArchs.map((targetArch) => {
      const binPath = join(workDir, `imcodes-speech-${targetArch}`);
      execFn('swiftc', ['-O', '-target', `${targetArch}-apple-macosx12.0`, ...frameworkArgs, srcPath, '-o', binPath], {
        stdio: 'inherit',
      });
      return binPath;
    });
    execFn('lipo', ['-create', ...thinBins, '-output', absOut], { stdio: 'inherit' });
    chmodSync(absOut, 0o755);
    adHocSignMacosSpeechHelper(execFn, absOut);
    return absOut;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * Compile `crates/imcodes-local-automation/native/imcodes-vision-ocr.swift` into a macOS binary
 * (`universal`, `arm64`, or `x64`) with SDK-aware weak linking for macOS 26+ Translation and
 * FoundationModels frameworks so older macOS versions still launch cleanly.
 */
export function buildMacosVisionOcrHelper({
  srcPath = DEFAULT_VISION_OCR_SWIFT_SRC,
  outPath = join(DEFAULT_SPEECH_BIN_DIR, 'imcodes-vision-ocr'),
  arch = 'universal',
  execFn = execFileSync,
} = {}) {
  if (!existsSync(srcPath)) {
    throw new Error(`Swift vision OCR helper source missing at ${srcPath}`);
  }
  const absOut = resolve(outPath);
  mkdirSync(dirname(absOut), { recursive: true });
  const targetArchs = arch === 'universal'
    ? ['arm64', 'x86_64']
    : [arch === 'x64' ? 'x86_64' : 'arm64'];
  let sdkPath = '';
  try {
    sdkPath = String(execFn('xcrun', ['--show-sdk-path'], { encoding: 'utf8' }) ?? '').trim();
  } catch {
    sdkPath = '';
  }
  const weakFrameworks = [];
  for (const fw of ['Translation', 'FoundationModels']) {
    if (
      sdkPath
      && (existsSync(join(sdkPath, 'System', 'Library', 'Frameworks', `${fw}.framework`))
        || existsSync(join(sdkPath, 'System', 'Library', 'Frameworks', `${fw}.tbd`)))
    ) {
      weakFrameworks.push('-Xlinker', '-weak_framework', '-Xlinker', fw);
    }
  }
  const buildOne = (targetArch, dest) => {
    execFn(
      'swiftc',
      ['-O', '-target', `${targetArch}-apple-macosx12.0`, srcPath, '-o', dest, ...weakFrameworks],
      { stdio: 'inherit' },
    );
  };
  if (targetArchs.length === 1) {
    buildOne(targetArchs[0], absOut);
    chmodSync(absOut, 0o755);
    adHocSignMacosSpeechHelper(execFn, absOut);
    return absOut;
  }
  const workDir = mkdtempSync(join(tmpdir(), 'imcodes-vision-ocr-build-'));
  try {
    const thinBins = targetArchs.map((targetArch) => {
      const binPath = join(workDir, `imcodes-vision-ocr-${targetArch}`);
      buildOne(targetArch, binPath);
      return binPath;
    });
    execFn('lipo', ['-create', ...thinBins, '-output', absOut], { stdio: 'inherit' });
    chmodSync(absOut, 0o755);
    adHocSignMacosSpeechHelper(execFn, absOut);
    return absOut;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function findReleaseMetallib(rootDir) {
  if (!existsSync(rootDir)) return null;
  const queue = [rootDir];
  while (queue.length > 0) {
    const dir = queue.shift();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        queue.push(fullPath);
      } else if (
        (entry.name === 'mlx.metallib' || entry.name === 'default.metallib')
        && inspectRegularFile(fullPath).isFile
      ) {
        return fullPath;
      }
    }
  }
  return null;
}

/**
 * Compile the macOS Apple Silicon Qwen3-ASR MLX helper (`imcodes-speech-mlx`) via `xcodebuild`
 * (required so `mlx-swift` Metal shaders compile into `mlx.metallib` / `default.metallib`),
 * falling back to `swift build` when `xcodebuild` is unavailable or fails.
 * Returns `null` on Intel-only (`x64`) builds or when the host lacks MLX build support (system fallback)
 * unless `requireMlx` is `true`, in which case missing non-x64 MLX binary or Metal shader library throws.
 */
export function buildMacosSpeechMlxHelper({
  pkgDir = DEFAULT_SPEECH_MLX_PKG_DIR,
  outDir = DEFAULT_SPEECH_BIN_DIR,
  arch = 'arm64',
  requireMlx = false,
  execFn = execFileSync,
  warnFn = (msg) => process.stderr.write(`${msg}\n`),
} = {}) {
  if (arch === 'x64') {
    return null;
  }
  const failOrFallback = (baseMsg, fallbackNote) => {
    if (requireMlx) {
      throw new Error(`${baseMsg} (--require-mlx)`);
    }
    warnFn(`${baseMsg}; ${fallbackNote}`);
    return null;
  };
  const manifestPath = join(resolve(pkgDir), 'Package.swift');
  if (!existsSync(manifestPath)) {
    return failOrFallback(`[pc-app build] MLX speech package missing at ${pkgDir}`, 'falling back to system speech');
  }
  const absPkgDir = resolve(pkgDir);
  const absOutDir = resolve(outDir);
  const derivedDataDir = join(absPkgDir, '.build', 'xcode-dd');

  let builtBin = null;
  let builtMetallib = null;

  try {
    execFn(
      'xcodebuild',
      [
        '-scheme',
        'ImcodesSpeechMlx',
        '-configuration',
        'Release',
        '-destination',
        'platform=macOS,arch=arm64',
        '-derivedDataPath',
        derivedDataDir,
      ],
      {
        cwd: absPkgDir,
        stdio: 'inherit',
      },
    );
    const xcodeReleaseDir = join(derivedDataDir, 'Build', 'Products', 'Release');
    const xcodeBin = join(xcodeReleaseDir, 'imcodes-speech-mlx');
    if (inspectRegularFile(xcodeBin).isFile) {
      builtBin = xcodeBin;
      builtMetallib = findReleaseMetallib(xcodeReleaseDir);
    } else {
      warnFn(
        `[pc-app build] xcodebuild produced no imcodes-speech-mlx binary under ${xcodeReleaseDir}; falling back to swift build`,
      );
    }
  } catch (err) {
    warnFn(
      `[pc-app build] xcodebuild for Qwen3-ASR MLX failed (${err instanceof Error ? err.message : String(err)}); falling back to swift build`,
    );
  }

  if (!builtBin) {
    try {
      execFn('swift', ['build', '--package-path', absPkgDir, '--arch', 'arm64', '-c', 'release'], {
        cwd: absPkgDir,
        stdio: 'inherit',
      });
    } catch (err) {
      return failOrFallback(
        `[pc-app build] swift build for Qwen3-ASR MLX failed (${err instanceof Error ? err.message : String(err)})`,
        'falling back to system speech',
      );
    }

    const binCandidates = [
      join(absPkgDir, '.build', 'release', 'imcodes-speech-mlx'),
      join(absPkgDir, '.build', 'arm64-apple-macosx', 'release', 'imcodes-speech-mlx'),
    ];
    builtBin = binCandidates.find((p) => inspectRegularFile(p).isFile) ?? null;
    if (!builtBin) {
      return failOrFallback(
        `[pc-app build] imcodes-speech-mlx binary not produced under ${absPkgDir}/.build`,
        'falling back to system speech',
      );
    }
    builtMetallib =
      findReleaseMetallib(join(absPkgDir, '.build', 'arm64-apple-macosx', 'release'))
      ?? findReleaseMetallib(join(absPkgDir, '.build', 'release'));
  }

  if (builtMetallib) {
    const metallibInfo = inspectRegularFile(builtMetallib);
    if (!metallibInfo.isFile || metallibInfo.size === 0) {
      builtMetallib = null;
    }
  }
  if (!builtMetallib && requireMlx) {
    throw new Error('[pc-app build] mlx.metallib/default.metallib not generated (--require-mlx)');
  }

  mkdirSync(absOutDir, { recursive: true });
  const destBin = join(absOutDir, 'imcodes-speech-mlx');
  cpSync(builtBin, destBin);
  chmodSync(destBin, 0o755);

  let destMetallib = null;
  if (builtMetallib) {
    destMetallib = join(absOutDir, 'mlx.metallib');
    cpSync(builtMetallib, destMetallib);
  } else {
    warnFn('[pc-app build] mlx.metallib/default.metallib not generated (MetalToolchain missing?); runtime will fall back to system speech');
  }

  return {
    binPath: destBin,
    metallibPath: destMetallib,
  };
}

export const REQUIRED_WIN_ASR_DLLS = [
  'onnxruntime.dll',
  'DirectML.dll',
  ...REQUIRED_WIN_CRT_DLLS,
];

function findFirstRegularFile(candidates) {
  for (const p of candidates) {
    if (!p) continue;
    const info = inspectRegularFile(p);
    if (info.isFile && info.size > 0) return p;
  }
  return '';
}

function collectDllsFromDirs(sourceDirs, destDir, skipLower = new Set()) {
  const seen = new Set(skipLower);
  const copied = [];
  for (const dir of sourceDirs) {
    if (!dir || !existsSync(dir)) continue;
    let entries;
    try {
      entries = readdirSync(dir).sort((a, b) => a.localeCompare(b, 'en'));
    } catch {
      continue;
    }
    for (const entry of entries) {
      const lower = entry.toLowerCase();
      if (!lower.endsWith('.dll') || isDisallowedWinRuntimeDll(lower)) continue;
      if (seen.has(lower)) continue;
      const srcPath = join(dir, entry);
      if (!inspectRegularFile(srcPath).isFile) continue;
      seen.add(lower);
      const destDll = join(destDir, entry);
      if (resolve(srcPath) !== resolve(destDll)) {
        cpSync(srcPath, destDll);
      }
      copied.push(destDll);
    }
  }
  return copied;
}

function collectLinuxOrtLibsFromDirs(sourceDirs, destDir) {
  const seen = new Set();
  const copied = [];
  for (const dir of sourceDirs) {
    if (!dir || !existsSync(dir)) continue;
    for (const entry of readdirSync(dir)) {
      const lower = entry.toLowerCase();
      if (!lower.startsWith('libonnxruntime') || !lower.includes('.so')) continue;
      if (seen.has(lower)) continue;
      const srcPath = join(dir, entry);
      if (!inspectRegularFile(srcPath).isFile) continue;
      seen.add(lower);
      const destLib = join(destDir, entry);
      cpSync(srcPath, destLib);
      copied.push(destLib);
    }
  }
  // NuGet ORT Linux packages ship libonnxruntime.so (SONAME libonnxruntime.so.1) without the .so.1 file.
  const baseSo = join(destDir, 'libonnxruntime.so');
  const sonameSo = join(destDir, 'libonnxruntime.so.1');
  if (existsSync(baseSo) && !existsSync(sonameSo)) {
    cpSync(baseSo, sonameSo);
    copied.push(sonameSo);
  }
  return copied;
}

function assertRequiredWinAsrDlls(dllPaths, contextLabel) {
  const presentLower = new Set(
    dllPaths
      .filter((p) => {
        if (!p) return false;
        const info = inspectRegularFile(p);
        return info.isFile && info.size > 0;
      })
      .map((p) => p.split(/[\\/]/).pop().toLowerCase()),
  );
  const missing = REQUIRED_WIN_ASR_DLLS.filter((name) => !presentLower.has(name.toLowerCase()));
  if (missing.length > 0) {
    throw new Error(`[pc-app build] Missing required Windows ASR DLL(s) (${missing.join(', ')}) in ${contextLabel} (--require-win-asr)`);
  }
}

function resolveOrtHeaderCandidates(absSdkDir) {
  return [
    join(absSdkDir, 'include'),
    join(absSdkDir, 'include', 'onnxruntime'),
    join(absSdkDir, 'include', 'onnxruntime', 'core', 'session'),
    join(absSdkDir, 'build', 'native', 'include'),
    join(absSdkDir, 'buildTransitive', 'native', 'include'),
  ];
}

function assertValidWinAsrSdk(ortSdkDir, arch = 'x64') {
  const absSdkDir = ortSdkDir ? resolve(ortSdkDir) : '';
  const includeDirs = absSdkDir ? resolveOrtHeaderCandidates(absSdkDir) : [];
  const headerPath = findFirstRegularFile(includeDirs.map((d) => join(d, 'onnxruntime_cxx_api.h')));
  const dmlHeaderPath = findFirstRegularFile(includeDirs.map((d) => join(d, 'dml_provider_factory.h')));
  const rid = arch === 'arm64' ? 'win-arm64' : 'win-x64';
  const libArchDir = arch === 'arm64' ? 'arm64' : 'x64';
  const importLibPath = absSdkDir
    ? findFirstRegularFile([
        join(absSdkDir, 'runtimes', rid, 'native', 'onnxruntime.lib'),
        join(absSdkDir, 'lib', 'onnxruntime.lib'),
        join(absSdkDir, 'build', 'native', 'lib', libArchDir, 'onnxruntime.lib'),
      ])
    : '';
  if (!absSdkDir || !headerPath || !dmlHeaderPath || !importLibPath) {
    throw new Error(
      '[pc-app build] ONNX Runtime DirectML Windows SDK missing or incomplete (set IMCODES_ONNXRUNTIME_WIN_DIR or ONNXRUNTIME_DIR with onnxruntime_cxx_api.h, dml_provider_factory.h, and onnxruntime.lib) (--require-win-asr)',
    );
  }
  return absSdkDir;
}

function assertValidLinuxAsrSdk(ortSdkDir) {
  const absSdkDir = ortSdkDir ? resolve(ortSdkDir) : '';
  const includeDirs = absSdkDir ? resolveOrtHeaderCandidates(absSdkDir) : [];
  const headerPath = findFirstRegularFile(includeDirs.map((d) => join(d, 'onnxruntime_cxx_api.h')));
  const sharedLibPath = absSdkDir
    ? findFirstRegularFile([
        join(absSdkDir, 'lib', 'libonnxruntime.so'),
        join(absSdkDir, 'lib64', 'libonnxruntime.so'),
        join(absSdkDir, 'runtimes', 'linux-x64', 'native', 'libonnxruntime.so'),
      ])
    : '';
  if (!absSdkDir || !headerPath || !sharedLibPath) {
    throw new Error(
      '[pc-app build] ONNX Runtime Linux SDK missing or incomplete (set IMCODES_ONNXRUNTIME_LINUX_DIR or ONNXRUNTIME_DIR with onnxruntime_cxx_api.h and libonnxruntime.so) (--require-linux-asr)',
    );
  }
  return absSdkDir;
}

/**
 * Compile or collect `imcodes-speech-win.exe` (and companion ONNX Runtime + DirectML DLLs)
 * on Windows hosts (`cmake` when available; returns `null` when native toolchain/SDK is absent
 * unless `requireWinAsr` is `true`, in which case missing SDK, binary, or DLLs throws).
 */
export function buildWindowsSpeechHelper({
  srcDir = DEFAULT_WIN_SPEECH_SRC_DIR,
  outDir = DEFAULT_WIN_SPEECH_BIN_DIR,
  arch = 'x64',
  requireWinAsr = false,
  execFn = execFileSync,
  warnFn = (msg) => process.stderr.write(`${msg}\n`),
  env = process.env,
  hostPlatform = process.platform,
  hostArch = process.arch,
} = {}) {
  const failOrWarn = (msg) => {
    if (requireWinAsr) {
      throw new Error(`${msg} (--require-win-asr)`);
    }
    warnFn(msg);
    return null;
  };
  const rawSdkDir = env.IMCODES_ONNXRUNTIME_WIN_DIR?.trim() || env.ONNXRUNTIME_DIR?.trim() || '';
  const ortSdkDir = requireWinAsr ? assertValidWinAsrSdk(rawSdkDir, arch) : (rawSdkDir ? resolve(rawSdkDir) : '');
  const rid = arch === 'arm64' ? 'win-arm64' : 'win-x64';
  const dmlArchDir = arch === 'arm64' ? 'arm64-win' : 'x64-win';
  const sdkDllDirs = ortSdkDir
    ? [
        join(ortSdkDir, 'runtimes', rid, 'native'),
        join(ortSdkDir, 'bin', dmlArchDir),
        join(ortSdkDir, 'lib'),
        join(ortSdkDir, 'bin'),
        env.IMCODES_DIRECTML_DLL_DIR?.trim(),
      ].filter(Boolean)
    : (env.IMCODES_DIRECTML_DLL_DIR?.trim() ? [env.IMCODES_DIRECTML_DLL_DIR.trim()] : []);
  const requiredCrtLower = new Set(REQUIRED_WIN_CRT_DLLS.map((name) => name.toLowerCase()));
  const collectBundleDlls = (extraDirs, destDir, crtFallbackDirs = []) => {
    // Keep required MSVC CRT selection strictly separated from generic SDK/companion DLL copying
    // so SDK-adjacent DLLs never shadow arch-scoped VC++ redistributable directories.
    const runtimeDlls = collectDllsFromDirs(extraDirs, destDir, requiredCrtLower);
    const vcRedistDirs = resolveWinVcRedistDirs({ arch, env, execFn, hostPlatform, hostArch });
    const crtDlls = collectRequiredWinCrtDlls(
      [...vcRedistDirs, ...crtFallbackDirs],
      destDir,
      new Set(),
      { arch, strictPeDirs: requireWinAsr ? crtFallbackDirs : [] },
    );
    return [...runtimeDlls, ...crtDlls];
  };
  const prebuiltPath = env.IMCODES_WIN_SPEECH_BIN_PATH?.trim();
  const absOutDir = resolve(outDir);
  if (prebuiltPath && existsSync(prebuiltPath)) {
    mkdirSync(absOutDir, { recursive: true });
    const destBin = join(absOutDir, 'imcodes-speech-win.exe');
    cpSync(prebuiltPath, destBin);
    const prebuiltDir = dirname(resolve(prebuiltPath));
    const runtimeDlls = collectBundleDlls([prebuiltDir, ...sdkDllDirs], absOutDir, [prebuiltDir]);
    if (requireWinAsr) {
      assertRequiredWinAsrDlls(runtimeDlls, absOutDir);
    }
    return { binPath: destBin, runtimeDlls };
  }

  const cmakeLists = join(resolve(srcDir), 'CMakeLists.txt');
  if (!existsSync(cmakeLists)) {
    return failOrWarn(`[pc-app build] Windows speech CMake source missing at ${srcDir}; skipping imcodes-speech-win.exe`);
  }

  const buildDir = join(resolve(srcDir), 'build');
  try {
    const cmakeArgs = ['-S', resolve(srcDir), '-B', buildDir, '-A', arch === 'arm64' ? 'ARM64' : 'x64'];
    if (ortSdkDir) {
      cmakeArgs.push(`-DONNXRUNTIME_DIR=${ortSdkDir}`);
    }
    if (requireWinAsr) {
      cmakeArgs.push('-DIMCODES_REQUIRE_ONNXRUNTIME=ON');
    }
    execFn('cmake', cmakeArgs, { stdio: 'inherit', env });
    execFn('cmake', ['--build', buildDir, '--config', 'Release'], { stdio: 'inherit', env });
  } catch (err) {
    return failOrWarn(
      `[pc-app build] CMake build for imcodes-speech-win.exe failed (${err instanceof Error ? err.message : String(err)})`,
    );
  }

  const builtBin = [
    join(buildDir, 'Release', 'imcodes-speech-win.exe'),
    join(buildDir, 'imcodes-speech-win.exe'),
  ].find((p) => existsSync(p));
  if (!builtBin) {
    return failOrWarn(`[pc-app build] imcodes-speech-win.exe not produced under ${buildDir}`);
  }

  mkdirSync(absOutDir, { recursive: true });
  const destBin = join(absOutDir, 'imcodes-speech-win.exe');
  cpSync(builtBin, destBin);
  const runtimeDlls = collectBundleDlls(sdkDllDirs, absOutDir);
  if (requireWinAsr) {
    assertRequiredWinAsrDlls(runtimeDlls, absOutDir);
  }
  return { binPath: destBin, runtimeDlls };
}

/**
 * Compile or collect `imcodes-speech-linux` (and companion ONNX Runtime `.so` files)
 * on Linux hosts.
 */
export function buildLinuxSpeechHelper({
  srcDir = DEFAULT_LINUX_SPEECH_SRC_DIR,
  outDir = DEFAULT_LINUX_SPEECH_BIN_DIR,
  requireLinuxAsr = false,
  execFn = execFileSync,
  warnFn = (msg) => process.stderr.write(`${msg}\n`),
  env = process.env,
} = {}) {
  const failOrWarn = (msg) => {
    if (requireLinuxAsr) {
      throw new Error(`${msg} (--require-linux-asr)`);
    }
    warnFn(msg);
    return null;
  };
  const rawSdkDir = env.IMCODES_ONNXRUNTIME_LINUX_DIR?.trim() || env.ONNXRUNTIME_DIR?.trim() || '';
  const ortSdkDir = requireLinuxAsr ? assertValidLinuxAsrSdk(rawSdkDir) : (rawSdkDir ? resolve(rawSdkDir) : '');
  const sdkLibDirs = ortSdkDir
    ? [
        join(ortSdkDir, 'runtimes', 'linux-x64', 'native'),
        join(ortSdkDir, 'lib'),
        join(ortSdkDir, 'lib64'),
      ]
    : [];
  const prebuiltPath = env.IMCODES_LINUX_SPEECH_BIN_PATH?.trim();
  const absOutDir = resolve(outDir);
  if (prebuiltPath && existsSync(prebuiltPath)) {
    mkdirSync(absOutDir, { recursive: true });
    const destBin = join(absOutDir, 'imcodes-speech-linux');
    cpSync(prebuiltPath, destBin);
    chmodSync(destBin, 0o755);
    const runtimeLibs = collectLinuxOrtLibsFromDirs([dirname(resolve(prebuiltPath)), ...sdkLibDirs], absOutDir);
    if (requireLinuxAsr && !runtimeLibs.some((p) => p.split(/[\\/]/).pop().startsWith('libonnxruntime.so'))) {
      throw new Error(`[pc-app build] Missing required libonnxruntime.so in ${absOutDir} (--require-linux-asr)`);
    }
    return { binPath: destBin, runtimeLibs };
  }

  const cmakeLists = join(resolve(srcDir), 'CMakeLists.txt');
  if (!existsSync(cmakeLists)) {
    return failOrWarn(`[pc-app build] Linux speech CMake source missing at ${srcDir}; skipping imcodes-speech-linux`);
  }

  const buildDir = join(resolve(srcDir), 'build');
  try {
    const cmakeArgs = ['-S', resolve(srcDir), '-B', buildDir, '-DCMAKE_BUILD_TYPE=Release'];
    if (ortSdkDir) {
      cmakeArgs.push(`-DONNXRUNTIME_DIR=${ortSdkDir}`);
    }
    if (requireLinuxAsr) {
      cmakeArgs.push('-DIMCODES_REQUIRE_ONNXRUNTIME=ON');
    }
    execFn('cmake', cmakeArgs, { stdio: 'inherit', env });
    execFn('cmake', ['--build', buildDir, '-j'], { stdio: 'inherit', env });
  } catch (err) {
    return failOrWarn(
      `[pc-app build] CMake build for imcodes-speech-linux failed (${err instanceof Error ? err.message : String(err)})`,
    );
  }

  const builtBin = join(buildDir, 'imcodes-speech-linux');
  if (!existsSync(builtBin)) {
    return failOrWarn(`[pc-app build] imcodes-speech-linux not produced under ${buildDir}`);
  }

  mkdirSync(absOutDir, { recursive: true });
  const destBin = join(absOutDir, 'imcodes-speech-linux');
  cpSync(builtBin, destBin);
  chmodSync(destBin, 0o755);
  const runtimeLibs = collectLinuxOrtLibsFromDirs(sdkLibDirs, absOutDir);
  if (requireLinuxAsr && !runtimeLibs.some((p) => p.split(/[\\/]/).pop().startsWith('libonnxruntime.so'))) {
    throw new Error(`[pc-app build] Missing required libonnxruntime.so in ${absOutDir} (--require-linux-asr)`);
  }
  return { binPath: destBin, runtimeLibs };
}

function runWindowsSigningScript(
  scriptArgs,
  { execFn = execFileSync, env = process.env, purpose = 'Windows release artifact verification' } = {},
) {
  const systemRoot = env.SystemRoot?.trim();
  if (!systemRoot) {
    throw new Error(`SystemRoot is required for ${purpose}`);
  }
  const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const signScript = join(REPO_ROOT, 'scripts', 'windows-sign-release-artifact.ps1');
  return execFn(
    powershell,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      signScript,
      ...scriptArgs,
    ],
    { env, stdio: 'inherit' },
  );
}

/**
 * Verify-and-backfill Windows Authenticode signatures across every PE binary
 * (`.exe`, `.dll`, and native `.node` modules) inside staged `daemon-runtime/`.
 * Existing valid signatures (for example `node.exe` and `.dll`s signed in `ci.yml`)
 * are preserved untouched; unsigned/missing items (such as `.node` addons) are signed.
 */
export function ensureWindowsStagedFileSigned({
  filePath,
  requireSign = false,
  execFn = execFileSync,
  env = process.env,
  purpose = 'Windows PE',
  windowsSigning = resolveWindowsSigningConfig(env),
}) {
  const fileInfo = inspectNonSymlinkRegularFile(filePath);
  if (fileInfo.isSymlink || !fileInfo.isFile || fileInfo.size === 0) {
    throw new Error(
      `${purpose} must be a non-empty regular file (not a symbolic link) before signing at ${filePath}`,
    );
  }
  if (!windowsSigning) {
    if (requireSign) {
      throw new Error(
        `Windows release signing configuration (Azure Artifact Signing or PFX) is required for ${purpose} signing (--require-sign)`,
      );
    }
    return { signed: false, preserved: false };
  }
  let alreadyValid = false;
  try {
    runWindowsSigningScript(
      buildWindowsSigningPsArgs({
        mode: 'Verify',
        artifactPath: filePath,
        config: windowsSigning,
      }),
      { execFn, env, purpose: `${purpose} pre-sign verification` },
    );
    alreadyValid = true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('SystemRoot is required')) {
      throw err;
    }
    alreadyValid = false;
  }
  if (alreadyValid) {
    return { signed: false, preserved: true };
  }
  runWindowsSigningScript(
    buildWindowsSigningPsArgs({
      mode: 'Sign',
      artifactPath: filePath,
      config: windowsSigning,
    }),
    { execFn, env, purpose: `${purpose} signing` },
  );
  return { signed: true, preserved: false };
}

export function ensureWindowsStagedDaemonRuntimeSigned({
  daemonRuntimeDir,
  requireSign = false,
  execFn = execFileSync,
  env = process.env,
}) {
  const windowsSigning = resolveWindowsSigningConfig(env);
  if (!windowsSigning) {
    if (requireSign) {
      throw new Error(
        'Windows release signing configuration (Azure Artifact Signing or PFX) is required for daemon-runtime signing (--require-sign)',
      );
    }
    return { signedCount: 0, preservedCount: 0, totalPeCount: 0 };
  }
  const peFiles = collectWindowsSignablePeFiles(daemonRuntimeDir, { includeNodeAddons: true });
  let preservedCount = 0;
  let signedCount = 0;
  for (const peFile of peFiles) {
    const result = ensureWindowsStagedFileSigned({
      filePath: peFile,
      requireSign,
      execFn,
      env,
      purpose: 'Windows daemon-runtime PE',
      windowsSigning,
    });
    if (result.preserved) {
      preservedCount += 1;
    } else if (result.signed) {
      signedCount += 1;
    }
  }
  return { signedCount, preservedCount, totalPeCount: peFiles.length };
}

export function assertBundledDaemonRuntimeLayout(daemonRuntimeDir, platform, { requireOpencode = false } = {}) {
  const absDir = resolve(daemonRuntimeDir);
  if (!existsSync(absDir) || !statSync(absDir).isDirectory()) {
    throw new Error(`Bundled daemon-runtime directory missing at ${absDir}`);
  }
  const entry = join(absDir, 'package', 'dist', 'src', 'index.js');
  if (!existsSync(entry) || !statSync(entry).isFile()) {
    throw new Error(`Bundled daemon-runtime entry missing at ${entry}`);
  }
  const nodePath = platform === 'win32'
    ? join(absDir, 'node.exe')
    : join(absDir, 'bin', 'node');
  if (!existsSync(nodePath) || !statSync(nodePath).isFile()) {
    throw new Error(`Bundled daemon-runtime Node binary missing at ${nodePath}`);
  }
  const imcodesCli = platform === 'win32'
    ? join(absDir, 'bin', 'imcodes.cmd')
    : join(absDir, 'bin', 'imcodes');
  if (!existsSync(imcodesCli) || !statSync(imcodesCli).isFile()) {
    throw new Error(`Bundled daemon-runtime CLI wrapper missing at ${imcodesCli}`);
  }
  const opencodeCli = join(absDir, ...getOpenCodeBundleRelativePath(platform).split('/'));
  const hasOpencode = existsSync(opencodeCli);
  if (requireOpencode && !hasOpencode) {
    throw new Error(`Bundled daemon-runtime OpenCode CLI missing at ${opencodeCli}`);
  }
  if (hasOpencode) {
    const ocStat = statSync(opencodeCli);
    if (!ocStat.isFile() || ocStat.size === 0) {
      throw new Error(`Bundled daemon-runtime OpenCode CLI is invalid or empty at ${opencodeCli}`);
    }
  }
  if (platform !== 'win32') {
    accessSync(nodePath, fsConstants.X_OK);
    accessSync(imcodesCli, fsConstants.X_OK);
    if (hasOpencode) {
      accessSync(opencodeCli, fsConstants.X_OK);
    }
  }
  return {
    absDir,
    entry,
    nodePath,
    imcodesCli,
    ...(hasOpencode ? { opencodeCli } : {}),
  };
}

const validateDaemonRuntimeLayout = assertBundledDaemonRuntimeLayout;

function stageBundledDaemonRuntime({
  platform,
  daemonRuntimeDir,
  requireDaemonRuntime = false,
  absStageDir,
}) {
  if (!daemonRuntimeDir) {
    if (requireDaemonRuntime) {
      throw new Error(`Bundled daemon-runtime missing for ${platform} staging at ${absStageDir} (--require-daemon-runtime)`);
    }
    return null;
  }
  const { absDir } = validateDaemonRuntimeLayout(daemonRuntimeDir, platform);
  const destDir = join(absStageDir, 'daemon-runtime');
  cpSync(absDir, destDir, { recursive: true, dereference: false });
  if (platform !== 'win32') {
    chmodSync(join(destDir, 'bin', 'node'), 0o755);
    chmodSync(join(destDir, 'bin', 'imcodes'), 0o755);
    const destOpencode = join(destDir, 'bin', 'opencode');
    if (existsSync(destOpencode)) {
      chmodSync(destOpencode, 0o755);
    }
  }
  return destDir;
}

/**
 * Stage `extraResources` for macOS, Windows, or Linux prior to `electron-builder` packing/signing.
 * - macOS: `imcodes`, `daemon-runtime/`, `imcodes-speech` (when provided), optional `imcodes-speech-mlx` (+ `mlx.metallib`), `bin/tmux`, `terminfo/`, `licenses/`
 * - Windows: `imcodes.exe` (manifest reset to `asInvoker`), `daemon-runtime/`, optional `imcodes-speech-win.exe` (+ companion `.dll`s)
 * - Linux: `imcodes`, `daemon-runtime/`, optional `imcodes-speech-linux` (+ companion `.so`s)
 */
function inspectNonSymlinkRegularFile(filePath) {
  if (!filePath) return { exists: false, isFile: false, isSymlink: false, size: 0 };
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink()) {
      return { exists: true, isFile: false, isSymlink: true, size: 0 };
    }
    return { exists: true, isFile: st.isFile(), isSymlink: false, size: st.size };
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      return { exists: false, isFile: false, isSymlink: false, size: 0 };
    }
    throw err;
  }
}

function assertNonSymlinkLocalAutomationBinary(info, filePath, expectedName, { required = false } = {}) {
  const suffix = required ? ' (--require-local-automation)' : '';
  if (!info.exists) {
    if (required) {
      throw new Error(`Bundled ${expectedName} missing at ${filePath || '(unset)'}${suffix}`);
    }
    return false;
  }
  if (info.isSymlink) {
    throw new Error(`Bundled ${expectedName} must not be a symbolic link at ${filePath}${suffix}`);
  }
  if (!info.isFile) {
    throw new Error(`Bundled ${expectedName} is not a regular file at ${filePath}${suffix}`);
  }
  if (info.size === 0) {
    throw new Error(`Bundled ${expectedName} is empty at ${filePath}${suffix}`);
  }
  return true;
}

function resolveStagedLocalAutomationBinary(localAutomationBinPath, platform, { requireLocalAutomation = false } = {}) {
  const expectedName = platform === 'win32' ? 'imcodes-local-automation.exe' : 'imcodes-local-automation';
  const info = inspectNonSymlinkRegularFile(localAutomationBinPath);
  if (!assertNonSymlinkLocalAutomationBinary(info, localAutomationBinPath, expectedName, { required: requireLocalAutomation })) {
    return null;
  }
  if (platform !== 'win32') {
    accessSync(localAutomationBinPath, fsConstants.X_OK);
  }
  return localAutomationBinPath;
}

export function stagePcAppResources({
  platform,
  nodeExePath,
  daemonRuntimeDir,
  requireDaemonRuntime = false,
  edgeNodeExePath,
  requireEdgeNode = false,
  tmuxDir,
  speechBinPath,
  mlxSpeechBinPath,
  mlxMetallibPath,
  winSpeechBinPath,
  winSpeechRuntimeDlls,
  linuxSpeechBinPath,
  linuxSpeechRuntimeLibs,
  localAutomationBinPath,
  requireLocalAutomation = false,
  visionOcrBinPath,
  requireWinAsr = false,
  requireLinuxAsr = false,
  stageDir,
  hostPlatform = process.platform,
  execFn = execFileSync,
  env = process.env,
}) {
  if (!nodeExePath || !existsSync(nodeExePath)) {
    throw new Error(`Standalone daemon binary missing at ${nodeExePath}`);
  }
  const absStageDir = resolve(stageDir);
  rmSync(absStageDir, { recursive: true, force: true });
  mkdirSync(absStageDir, { recursive: true });

  if (platform === 'darwin') {
    accessSync(nodeExePath, fsConstants.X_OK);
    const destExe = join(absStageDir, 'imcodes');
    cpSync(nodeExePath, destExe);
    chmodSync(destExe, 0o755);

    let destSpeech = null;
    if (speechBinPath) {
      if (!existsSync(speechBinPath)) {
        throw new Error(`Speech helper binary missing at ${speechBinPath}`);
      }
      accessSync(speechBinPath, fsConstants.X_OK);
      destSpeech = join(absStageDir, 'imcodes-speech');
      cpSync(speechBinPath, destSpeech);
      chmodSync(destSpeech, 0o755);
    }

    let destMlxSpeech = null;
    if (mlxSpeechBinPath && inspectRegularFile(mlxSpeechBinPath).isFile) {
      accessSync(mlxSpeechBinPath, fsConstants.X_OK);
      destMlxSpeech = join(absStageDir, 'imcodes-speech-mlx');
      cpSync(mlxSpeechBinPath, destMlxSpeech);
      chmodSync(destMlxSpeech, 0o755);
      const metallibInfo = mlxMetallibPath ? inspectRegularFile(mlxMetallibPath) : null;
      if (metallibInfo?.isFile && metallibInfo.size > 0) {
        cpSync(mlxMetallibPath, join(absStageDir, 'mlx.metallib'));
      }
    }

    let destLocalAutomation = null;
    const validLocalAutomation = resolveStagedLocalAutomationBinary(localAutomationBinPath, platform, { requireLocalAutomation });
    if (validLocalAutomation) {
      destLocalAutomation = join(absStageDir, 'imcodes-local-automation');
      copyFileSync(validLocalAutomation, destLocalAutomation);
      chmodSync(destLocalAutomation, 0o755);
    }

    let destVisionOcr = null;
    if (visionOcrBinPath && inspectRegularFile(visionOcrBinPath).isFile) {
      accessSync(visionOcrBinPath, fsConstants.X_OK);
      destVisionOcr = join(absStageDir, 'imcodes-vision-ocr');
      cpSync(visionOcrBinPath, destVisionOcr);
      chmodSync(destVisionOcr, 0o755);
    }

    const layout = validateBundledTmuxLayout(tmuxDir);
    const destBinDir = join(absStageDir, 'bin');
    const destTmux = join(destBinDir, 'tmux');
    mkdirSync(destBinDir, { recursive: true });
    cpSync(layout.tmuxBin, destTmux);
    chmodSync(destTmux, 0o755);
    cpSync(layout.terminfoDir, join(absStageDir, 'terminfo'), { recursive: true });
    cpSync(layout.licensesDir, join(absStageDir, 'licenses'), { recursive: true });
    const stagedDaemonRuntime = stageBundledDaemonRuntime({
      platform,
      daemonRuntimeDir,
      requireDaemonRuntime,
      absStageDir,
    });
    stripMacosMetadataFiles(absStageDir);

    return {
      stageDir: absStageDir,
      imcodesPath: destExe,
      ...(stagedDaemonRuntime ? { daemonRuntimeDir: stagedDaemonRuntime } : {}),
      ...(destSpeech ? { speechBinPath: destSpeech } : {}),
      ...(destMlxSpeech ? { mlxSpeechBinPath: destMlxSpeech } : {}),
      ...(destLocalAutomation ? { localAutomationBinPath: destLocalAutomation } : {}),
      ...(destVisionOcr ? { visionOcrBinPath: destVisionOcr } : {}),
      tmuxBin: destTmux,
      terminfoDir: join(absStageDir, 'terminfo'),
      licensesDir: join(absStageDir, 'licenses'),
    };
  }

  if (platform === 'win32') {
    const destExe = join(absStageDir, 'imcodes.exe');
    cpSync(nodeExePath, destExe);
    if (statSync(destExe).size === 0) {
      throw new Error(`Staged imcodes.exe is empty at ${destExe}`);
    }
    if (hostPlatform === 'win32') {
      // Controlled-node binaries embed `requireAdministrator` so double-clicked
      // installers elevate, whereas PC App runs unelevated (`perMachine: false`)
      // and must ship `resources\imcodes.exe` with `asInvoker` to avoid
      // CreateProcess ERROR_ELEVATION_REQUIRED (EACCES). `-Mode Manifest` strips
      // any existing Authenticode certificate table (`signtool remove /s`) prior
      // to `mt.exe` so subsequent electron-builder signing never fails with 0x800700C1.
      runWindowsSigningScript(
        [
          '-Mode',
          'Manifest',
          '-ArtifactPath',
          destExe,
          '-RequestedExecutionLevel',
          'asInvoker',
        ],
        { execFn, env, purpose: 'Windows imcodes.exe manifest rewrite' },
      );
    }
    let destWinSpeech = null;
    const stagedDlls = [];
    if (winSpeechBinPath && existsSync(winSpeechBinPath)) {
      destWinSpeech = join(absStageDir, 'imcodes-speech-win.exe');
      cpSync(winSpeechBinPath, destWinSpeech);
      for (const dllPath of winSpeechRuntimeDlls ?? []) {
        if (dllPath && existsSync(dllPath)) {
          const dllName = dllPath.split(/[\\/]/).pop();
          if (isDisallowedWinRuntimeDll(dllName)) continue;
          const destDll = join(absStageDir, dllName);
          if (resolve(dllPath) !== resolve(destDll)) {
            cpSync(dllPath, destDll);
          }
          stagedDlls.push(destDll);
        }
      }
    }
    if (requireWinAsr) {
      if (!destWinSpeech) {
        throw new Error(`Bundled imcodes-speech-win.exe missing for Windows staging at ${absStageDir} (--require-win-asr)`);
      }
      assertRequiredWinAsrDlls(stagedDlls, absStageDir);
    }
    let stagedEdgeExe = null;
    let localeServersIni = null;
    let installEdgePs1 = null;
    if (edgeNodeExePath) {
      const edgeInfo = inspectRegularFile(edgeNodeExePath);
      if (!edgeInfo.isFile || edgeInfo.size === 0) {
        throw new Error(`Controlled-node binary missing or empty at ${edgeNodeExePath}`);
      }
      const controlledNodeDir = join(absStageDir, 'controlled-node');
      mkdirSync(controlledNodeDir, { recursive: true });
      stagedEdgeExe = join(controlledNodeDir, 'imcodes-edge.exe');
      cpSync(edgeNodeExePath, stagedEdgeExe);
      localeServersIni = join(controlledNodeDir, 'locale-servers.ini');
      writeLocaleServersIni({ env, outFile: localeServersIni });
      installEdgePs1 = join(controlledNodeDir, 'install-edge.ps1');
      writeWindowsEdgeInstallPs1({ outFile: installEdgePs1 });
    } else if (requireEdgeNode) {
      throw new Error(`Bundled imcodes-edge.exe missing for Windows staging at ${absStageDir} (--require-edge-node)`);
    }
    const stagedDaemonRuntime = stageBundledDaemonRuntime({
      platform,
      daemonRuntimeDir,
      requireDaemonRuntime,
      absStageDir,
    });
    let destLocalAutomationWin = null;
    const validLocalAutomationWin = resolveStagedLocalAutomationBinary(localAutomationBinPath, platform, { requireLocalAutomation });
    if (validLocalAutomationWin) {
      destLocalAutomationWin = join(absStageDir, 'imcodes-local-automation.exe');
      copyFileSync(validLocalAutomationWin, destLocalAutomationWin);
    }
    return {
      stageDir: absStageDir,
      imcodesPath: destExe,
      ...(stagedDaemonRuntime ? { daemonRuntimeDir: stagedDaemonRuntime } : {}),
      ...(destWinSpeech ? { winSpeechBinPath: destWinSpeech, winSpeechRuntimeDlls: stagedDlls } : {}),
      ...(stagedEdgeExe ? { edgeNodeExePath: stagedEdgeExe, localeServersIni, installEdgePs1 } : {}),
      ...(destLocalAutomationWin ? { localAutomationBinPath: destLocalAutomationWin } : {}),
    };
  }

  if (platform === 'linux') {
    accessSync(nodeExePath, fsConstants.X_OK);
    const destExe = join(absStageDir, 'imcodes');
    cpSync(nodeExePath, destExe);
    chmodSync(destExe, 0o755);
    let destLinuxSpeech = null;
    const stagedLibs = [];
    if (linuxSpeechBinPath && existsSync(linuxSpeechBinPath)) {
      destLinuxSpeech = join(absStageDir, 'imcodes-speech-linux');
      cpSync(linuxSpeechBinPath, destLinuxSpeech);
      chmodSync(destLinuxSpeech, 0o755);
      for (const libPath of linuxSpeechRuntimeLibs ?? []) {
        if (libPath && existsSync(libPath)) {
          const libName = libPath.split(/[\\/]/).pop();
          const destLib = join(absStageDir, libName);
          if (resolve(libPath) !== resolve(destLib)) {
            cpSync(libPath, destLib);
          }
          stagedLibs.push(destLib);
        }
      }
    }
    if (requireLinuxAsr) {
      if (!destLinuxSpeech) {
        throw new Error(`Bundled imcodes-speech-linux missing for Linux staging at ${absStageDir} (--require-linux-asr)`);
      }
      if (!stagedLibs.some((p) => p.split(/[\\/]/).pop().startsWith('libonnxruntime.so'))) {
        throw new Error(`Bundled libonnxruntime.so missing for Linux staging at ${absStageDir} (--require-linux-asr)`);
      }
    }
    const stagedDaemonRuntime = stageBundledDaemonRuntime({
      platform,
      daemonRuntimeDir,
      requireDaemonRuntime,
      absStageDir,
    });
    let destLocalAutomationLinux = null;
    const validLocalAutomationLinux = resolveStagedLocalAutomationBinary(localAutomationBinPath, platform, { requireLocalAutomation });
    if (validLocalAutomationLinux) {
      destLocalAutomationLinux = join(absStageDir, 'imcodes-local-automation');
      copyFileSync(validLocalAutomationLinux, destLocalAutomationLinux);
      chmodSync(destLocalAutomationLinux, 0o755);
    }
    return {
      stageDir: absStageDir,
      imcodesPath: destExe,
      ...(stagedDaemonRuntime ? { daemonRuntimeDir: stagedDaemonRuntime } : {}),
      ...(destLinuxSpeech ? { linuxSpeechBinPath: destLinuxSpeech, linuxSpeechRuntimeLibs: stagedLibs } : {}),
      ...(destLocalAutomationLinux ? { localAutomationBinPath: destLocalAutomationLinux } : {}),
    };
  }

  throw new Error(`Unsupported platform for stagePcAppResources: ${platform}`);
}

const FORBIDDEN_BIND_SMOKE_MARKERS = ['pending_setup', 'requires Administrator', 'Installing IM.codes'];

function runPackagedCliSmoke(cliPath, args, { platform, execFn = execFileSync, env = process.env, isolatedHome }) {
  const smokeEnv = {
    ...env,
    HOME: isolatedHome,
    ...(platform === 'win32' ? { USERPROFILE: isolatedHome } : {}),
    IMCODES_HOME: join(isolatedHome, '.imcodes'),
    IMCODES_MUX: platform === 'win32' ? 'conpty' : 'tmux',
    ...(platform === 'win32' ? {} : { PATH: env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin' }),
  };
  let out;
  if (platform === 'win32' && execFn === execFileSync) {
    const resolved = resolvePlatformCommand(cliPath, args, { platform: 'win32', env: smokeEnv });
    out = String(execFn(resolved.command, resolved.args, {
      env: smokeEnv,
      encoding: 'utf8',
      stdio: 'pipe',
      ...resolved.options,
    }) ?? '').trim();
  } else {
    out = String(execFn(cliPath, args, {
      env: smokeEnv,
      encoding: 'utf8',
      stdio: 'pipe',
    }) ?? '').trim();
  }
  for (const marker of FORBIDDEN_BIND_SMOKE_MARKERS) {
    if (out.includes(marker)) {
      throw new Error(`Bundled ${cliPath} ${args.join(' ')} unexpectedly entered controlled-node flow (${marker})`);
    }
  }
  return out;
}

function verifyTopLevelBindHelpSmoke(bundledImcodes, { platform, execFn, env, isolatedHome }) {
  const bindHelp = runPackagedCliSmoke(bundledImcodes, ['bind', '--help'], {
    platform,
    execFn,
    env,
    isolatedHome,
  });
  if (!/\bbind\b/i.test(bindHelp)) {
    throw new Error(`Bundled ${bundledImcodes} bind --help output invalid: ${bindHelp}`);
  }
  return bindHelp;
}

/**
 * Verify bundled `resources/daemon-runtime` layout and smoke-test `bin/imcodes[.cmd]`
 * (`--version` and `bind --help` exit 0 in an isolated home without entering `installerLaunch`).
 */
export function verifyPackagedDaemonRuntime({
  resourcesDir,
  platform,
  execFn = execFileSync,
  env = process.env,
  requireDaemonRuntime = false,
  requireOpencode = false,
}) {
  const daemonRuntimeDir = join(resourcesDir, 'daemon-runtime');
  if (!existsSync(daemonRuntimeDir)) {
    if (requireDaemonRuntime) {
      throw new Error(`Bundled daemon-runtime missing at ${daemonRuntimeDir} (--require-daemon-runtime)`);
    }
    return null;
  }
  const layout = validateDaemonRuntimeLayout(daemonRuntimeDir, platform, { requireOpencode });
  const isolatedHome = mkdtempSync(join(tmpdir(), 'imcodes-pc-app-daemon-runtime-smoke-'));
  try {
    const cliVersion = runPackagedCliSmoke(layout.imcodesCli, ['--version'], {
      platform,
      execFn,
      env,
      isolatedHome,
    });
    if (!cliVersion) {
      throw new Error(`Bundled daemon-runtime CLI returned empty --version output at ${layout.imcodesCli}`);
    }
    const bindHelp = runPackagedCliSmoke(layout.imcodesCli, ['bind', '--help'], {
      platform,
      execFn,
      env,
      isolatedHome,
    });
    if (!/\bbind\b/i.test(bindHelp)) {
      throw new Error(`Bundled daemon-runtime CLI bind --help output invalid at ${layout.imcodesCli}: ${bindHelp}`);
    }
    return {
      daemonRuntimeDir,
      imcodesCli: layout.imcodesCli,
      nodePath: layout.nodePath,
      ...(layout.opencodeCli ? { opencodeCli: layout.opencodeCli } : {}),
      cliVersion,
      bindHelpVerified: true,
    };
  } finally {
    rmSync(isolatedHome, { recursive: true, force: true });
  }
}

/**
 * Verify all V1 packaging gates inside a built macOS `.app` bundle:
 *  - Presence & executable bit of `Contents/Resources/imcodes`
 *  - Gates ①, ②, layout (`bin/tmux`, `terminfo/`, `licenses/`), and ④ via `verifyBundledTmux`
 *  - Optional/required `Contents/Resources/daemon-runtime` layout + `--version` / `bind --help` smoke check
 *  - Gate ③ (`codesign --verify --deep --strict <app>` plus nested `bin/tmux` & `imcodes`)
 *  - Optional `xcrun stapler validate <app>` when `requireNotarized` is true
 *  - `Contents/Resources/imcodes --version` execution in an isolated env with no OCU helper (§6.2)
 */
export function verifyPackagedMacosApp(
  appPath,
  {
    execFn = execFileSync,
    requireNotarized = false,
    requireAppUpdateYml = requireNotarized,
    requireMlx = false,
    requireLocalAutomation = false,
    requireUniversalLocalAutomation = false,
    requireDaemonRuntime = false,
    requireUniversalDaemonRuntime = true,
  } = {},
) {
  const absApp = resolve(appPath);
  if (!absApp.endsWith('.app') || !existsSync(absApp)) {
    throw new Error(`Packaged macOS .app bundle not found at ${absApp}`);
  }
  const resourcesDir = join(absApp, 'Contents', 'Resources');
  const bundledImcodes = join(resourcesDir, 'imcodes');
  const imcodesInfo = inspectRegularFile(bundledImcodes);
  if (!imcodesInfo.exists) {
    throw new Error(`Bundled imcodes daemon missing at ${bundledImcodes}`);
  }
  if (!imcodesInfo.isFile) {
    throw new Error(`Bundled imcodes daemon is not a regular file at ${bundledImcodes}`);
  }
  accessSync(bundledImcodes, fsConstants.X_OK);

  const bundledSpeech = join(resourcesDir, 'imcodes-speech');
  const speechInfo = inspectRegularFile(bundledSpeech);
  if (!speechInfo.exists) {
    throw new Error(`Bundled imcodes-speech helper missing at ${bundledSpeech}`);
  }
  if (!speechInfo.isFile) {
    throw new Error(`Bundled imcodes-speech helper is not a regular file at ${bundledSpeech}`);
  }
  accessSync(bundledSpeech, fsConstants.X_OK);

  const bundledMlxSpeech = join(resourcesDir, 'imcodes-speech-mlx');
  const mlxSpeechInfo = inspectRegularFile(bundledMlxSpeech);
  if (requireMlx && !mlxSpeechInfo.exists) {
    throw new Error(`Bundled imcodes-speech-mlx helper missing at ${bundledMlxSpeech}`);
  }
  if (mlxSpeechInfo.exists && !mlxSpeechInfo.isFile) {
    throw new Error(`Bundled imcodes-speech-mlx helper is not a regular file at ${bundledMlxSpeech}`);
  }
  const hasMlxSpeech = mlxSpeechInfo.isFile;
  if (hasMlxSpeech) {
    accessSync(bundledMlxSpeech, fsConstants.X_OK);
  }
  const bundledMlxMetallib = join(resourcesDir, 'mlx.metallib');
  const metallibInfo = inspectRegularFile(bundledMlxMetallib);
  if (requireMlx) {
    if (!metallibInfo.exists) {
      throw new Error(`Bundled mlx.metallib missing at ${bundledMlxMetallib}`);
    }
    if (!metallibInfo.isFile) {
      throw new Error(`Bundled mlx.metallib is not a regular file at ${bundledMlxMetallib}`);
    }
    if (metallibInfo.size === 0) {
      throw new Error(`Bundled mlx.metallib is empty at ${bundledMlxMetallib}`);
    }
  }
  const hasMlxMetallib = metallibInfo.isFile && metallibInfo.size > 0;

  const bundledLocalAutomation = join(resourcesDir, 'imcodes-local-automation');
  const localAutomationInfo = inspectNonSymlinkRegularFile(bundledLocalAutomation);
  const hasLocalAutomation = assertNonSymlinkLocalAutomationBinary(
    localAutomationInfo,
    bundledLocalAutomation,
    'imcodes-local-automation',
    { required: requireLocalAutomation },
  );
  if (hasLocalAutomation) {
    accessSync(bundledLocalAutomation, fsConstants.X_OK);
  }

  if (requireAppUpdateYml) {
    const bundledAppUpdateYml = join(resourcesDir, 'app-update.yml');
    const appUpdateInfo = inspectRegularFile(bundledAppUpdateYml);
    if (!appUpdateInfo.exists) {
      throw new Error(`Bundled app-update.yml missing at ${bundledAppUpdateYml}`);
    }
    if (!appUpdateInfo.isFile) {
      throw new Error(`Bundled app-update.yml is not a regular file at ${bundledAppUpdateYml}`);
    }
    if (appUpdateInfo.size === 0) {
      throw new Error(`Bundled app-update.yml is empty at ${bundledAppUpdateYml}`);
    }
    const appUpdateContent = readFileSync(bundledAppUpdateYml, 'utf8');
    let parsedAppUpdate;
    try {
      parsedAppUpdate = parseYaml(appUpdateContent);
    } catch (err) {
      throw new Error(`Bundled app-update.yml is invalid YAML at ${bundledAppUpdateYml}: ${err instanceof Error ? err.message : String(err)}`);
    }
    const rawAppUpdateUrl = (
      parsedAppUpdate
      && typeof parsedAppUpdate === 'object'
      && !Array.isArray(parsedAppUpdate)
      && typeof parsedAppUpdate.url === 'string'
    )
      ? parsedAppUpdate.url.trim()
      : '';
    let validAppUpdateUrl = false;
    if (rawAppUpdateUrl) {
      try {
        const parsedUrl = new URL(rawAppUpdateUrl);
        validAppUpdateUrl = (
          parsedUrl.protocol === 'https:'
          && !parsedUrl.username
          && !parsedUrl.password
          && Boolean(parsedUrl.hostname)
        );
      } catch {
        validAppUpdateUrl = false;
      }
    }
    if (!validAppUpdateUrl) {
      throw new Error(`Bundled app-update.yml missing valid url entry at ${bundledAppUpdateYml}`);
    }
  }

  const tmuxReport = verifyBundledTmux(resourcesDir, { execFn });
  const daemonRuntime = verifyPackagedDaemonRuntime({
    resourcesDir,
    platform: 'darwin',
    execFn,
    requireDaemonRuntime,
  });

  // Gate 3: verify nested Mach-O binaries explicitly, then deep-verify outer .app seal.
  execFn('codesign', ['--verify', '--strict', '--verbose=2', tmuxReport.tmuxBin], { stdio: 'pipe' });
  execFn('codesign', ['--verify', '--strict', '--verbose=2', bundledImcodes], { stdio: 'pipe' });
  execFn('codesign', ['--verify', '--strict', '--verbose=2', bundledSpeech], { stdio: 'pipe' });
  if (hasMlxSpeech) {
    execFn('codesign', ['--verify', '--strict', '--verbose=2', bundledMlxSpeech], { stdio: 'pipe' });
  }
  if (hasLocalAutomation) {
    if (requireUniversalLocalAutomation) {
      const archs = new Set(readMachOArchs(bundledLocalAutomation, execFn));
      const missingArchs = UNIVERSAL_MACOS_REQUIRED_ARCHS.filter((arch) => !archs.has(arch));
      if (missingArchs.length > 0) {
        throw new Error(
          `Bundled imcodes-local-automation must be a universal binary (${UNIVERSAL_MACOS_REQUIRED_ARCHS.join('+')}), missing [${missingArchs.join(', ')}] at ${bundledLocalAutomation}`,
        );
      }
    }
    execFn('codesign', ['--verify', '--strict', '--verbose=2', bundledLocalAutomation], { stdio: 'pipe' });
  }
  if (daemonRuntime?.nodePath) {
    if (requireUniversalDaemonRuntime) {
      assertUniversalMacosDaemonRuntimeBinaries(daemonRuntime.daemonRuntimeDir, { execFn });
    }
    execFn('codesign', ['--verify', '--strict', '--verbose=2', daemonRuntime.nodePath], { stdio: 'pipe' });
    if (daemonRuntime.opencodeCli) {
      execFn('codesign', ['--verify', '--strict', '--verbose=2', daemonRuntime.opencodeCli], { stdio: 'pipe' });
    }
    for (const machOFile of collectDaemonRuntimeMachOFiles(join(daemonRuntime.daemonRuntimeDir, 'package'), daemonRuntime.daemonRuntimeDir)) {
      execFn('codesign', ['--verify', '--strict', '--verbose=2', machOFile], { stdio: 'pipe' });
    }
  }
  execFn('codesign', ['--verify', '--deep', '--strict', '--verbose=2', absApp], { stdio: 'pipe' });

  if (requireNotarized) {
    execFn('xcrun', ['stapler', 'validate', absApp], { stdio: 'pipe' });
  }

  // §6.2: prove the packaged daemon runs healthy without OCU helper in a clean isolated environment.
  const isolatedHome = mkdtempSync(join(tmpdir(), 'imcodes-pc-app-daemon-smoke-'));
  let daemonVersion = '';
  try {
    daemonVersion = String(execFn(bundledImcodes, ['--version'], {
      env: {
        HOME: isolatedHome,
        IMCODES_HOME: join(isolatedHome, '.imcodes'),
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      },
      encoding: 'utf8',
      stdio: 'pipe',
    }) ?? '').trim();
    if (!daemonVersion) {
      throw new Error(`Bundled imcodes returned empty --version output at ${bundledImcodes}`);
    }
    if (daemonRuntime) {
      verifyTopLevelBindHelpSmoke(bundledImcodes, { platform: 'darwin', execFn, env: process.env, isolatedHome });
    }
  } finally {
    rmSync(isolatedHome, { recursive: true, force: true });
  }

  return {
    appPath: absApp,
    resourcesDir,
    imcodesPath: bundledImcodes,
    ...(daemonRuntime ? { daemonRuntime } : {}),
    ...(hasMlxSpeech ? { mlxSpeechPath: bundledMlxSpeech } : {}),
    ...(hasLocalAutomation ? { localAutomationPath: bundledLocalAutomation } : {}),
    mlxMetallibPresent: hasMlxMetallib,
    daemonVersion,
    tmuxReport,
    codesignVerified: true,
    stapleValidated: requireNotarized,
  };
}

/**
 * Verify a packaged Windows unpacked app directory (`resources/imcodes.exe` + optional NSIS `.exe`
 * Authenticode signature check).
 */
export function verifyPackagedWindowsDir(
  winUnpackedDir,
  {
    installerExePath,
    expectedSignerSha256 = '',
    requireWinAsr = false,
    requireEdgeNode = false,
    requireLocalAutomation = false,
    requireDaemonRuntime = false,
    requireSign = false,
    platform = process.platform,
    execFn = execFileSync,
    env = process.env,
  } = {},
) {
  const absWinDir = resolve(winUnpackedDir);
  if (!existsSync(absWinDir)) {
    throw new Error(`Packaged Windows unpacked directory not found at ${absWinDir}`);
  }
  const appExe = join(absWinDir, 'IM.codes.exe');
  if (!existsSync(appExe) || statSync(appExe).size === 0) {
    throw new Error(`Packaged Windows shell executable missing at ${appExe}`);
  }
  const resourcesDir = join(absWinDir, 'resources');
  const bundledDaemon = join(resourcesDir, 'imcodes.exe');
  if (!existsSync(bundledDaemon) || statSync(bundledDaemon).size === 0) {
    throw new Error(`Bundled imcodes.exe missing at ${bundledDaemon}`);
  }
  if (installerExePath && !existsSync(resolve(installerExePath))) {
    throw new Error(`Windows NSIS installer missing at ${installerExePath}`);
  }

  const winSpeechExe = join(resourcesDir, 'imcodes-speech-win.exe');
  const winSpeechInfo = inspectRegularFile(winSpeechExe);
  const winSpeechPresent = winSpeechInfo.isFile && winSpeechInfo.size > 0;
  let winAsrProbeVerified = false;
  if (requireWinAsr) {
    if (!winSpeechPresent) {
      throw new Error(`Bundled imcodes-speech-win.exe missing or empty at ${winSpeechExe} (--require-win-asr)`);
    }
    const resourceEntries = readdirSync(resourcesDir).map((name) => join(resourcesDir, name));
    assertRequiredWinAsrDlls(resourceEntries, resourcesDir);
  }

  const bundledEdgeExe = join(resourcesDir, 'controlled-node', 'imcodes-edge.exe');
  const bundledEdgeIni = join(resourcesDir, 'controlled-node', 'locale-servers.ini');
  const bundledEdgePs1 = join(resourcesDir, 'controlled-node', 'install-edge.ps1');
  const bundledEdgeInfo = inspectRegularFile(bundledEdgeExe);
  const bundledEdgePresent = bundledEdgeInfo.isFile && bundledEdgeInfo.size > 0;
  if (requireEdgeNode && !bundledEdgePresent) {
    throw new Error(`Bundled controlled-node imcodes-edge.exe missing at ${bundledEdgeExe} (--require-edge-node)`);
  }
  const localAutomationExe = join(resourcesDir, 'imcodes-local-automation.exe');
  const localAutomationInfo = inspectNonSymlinkRegularFile(localAutomationExe);
  const localAutomationPresent = assertNonSymlinkLocalAutomationBinary(
    localAutomationInfo,
    localAutomationExe,
    'imcodes-local-automation.exe',
    { required: requireLocalAutomation },
  );
  if (bundledEdgePresent) {
    const iniInfo = inspectRegularFile(bundledEdgeIni);
    if (!iniInfo.isFile || iniInfo.size === 0) {
      throw new Error(`Bundled controlled-node locale-servers.ini missing at ${bundledEdgeIni}`);
    }
    const ps1Info = inspectRegularFile(bundledEdgePs1);
    if (!ps1Info.isFile || ps1Info.size === 0) {
      throw new Error(`Bundled controlled-node install-edge.ps1 missing at ${bundledEdgePs1}`);
    }
  }

  let daemonVersion = null;
  let manifestVerified = false;
  if (platform === 'win32') {
    const isolatedHome = mkdtempSync(join(tmpdir(), 'imcodes-pc-app-win-smoke-'));
    try {
      daemonVersion = String(execFn(bundledDaemon, ['--version'], {
        env: {
          ...env,
          HOME: isolatedHome,
          USERPROFILE: isolatedHome,
          IMCODES_HOME: join(isolatedHome, '.imcodes'),
        },
        encoding: 'utf8',
        stdio: 'pipe',
      }) ?? '').trim();
      if (!daemonVersion) {
        throw new Error(`Bundled imcodes.exe returned empty --version output at ${bundledDaemon}`);
      }
      if (requireWinAsr) {
        const rawProbe = String(execFn(winSpeechExe, ['probe'], {
          env: {
            ...env,
            HOME: isolatedHome,
            USERPROFILE: isolatedHome,
          },
          encoding: 'utf8',
          stdio: 'pipe',
        }) ?? '').trim();
        let parsedProbe;
        try {
          parsedProbe = JSON.parse(rawProbe);
        } catch (err) {
          throw new Error(
            `Packaged imcodes-speech-win.exe probe returned invalid JSON: ${rawProbe} (${err instanceof Error ? err.message : String(err)}) (--require-win-asr)`,
          );
        }
        if (!parsedProbe || parsedProbe.ok !== true || parsedProbe.localAsrSupported !== true) {
          throw new Error(
            `Packaged imcodes-speech-win.exe probe failed localAsrSupported check: ${rawProbe} (--require-win-asr)`,
          );
        }
        winAsrProbeVerified = true;
      }
    } finally {
      rmSync(isolatedHome, { recursive: true, force: true });
    }
    runWindowsSigningScript(
      [
        '-Mode',
        'Manifest',
        '-VerifyOnly',
        '-ArtifactPath',
        bundledDaemon,
        '-RequestedExecutionLevel',
        'asInvoker',
      ],
      { execFn, env, purpose: 'Windows imcodes.exe manifest verification' },
    );
    manifestVerified = true;
  }

  const daemonRuntime = verifyPackagedDaemonRuntime({
    resourcesDir,
    platform: 'win32',
    execFn,
    env,
    requireDaemonRuntime,
  });
  if (platform === 'win32' && daemonRuntime) {
    const bindSmokeHome = mkdtempSync(join(tmpdir(), 'imcodes-pc-app-win-bind-smoke-'));
    try {
      verifyTopLevelBindHelpSmoke(bundledDaemon, { platform: 'win32', execFn, env, isolatedHome: bindSmokeHome });
    } finally {
      rmSync(bindSmokeHome, { recursive: true, force: true });
    }
  }

  const windowsSigning = resolveWindowsSigningConfig(env);
  const daemonRuntimePeFiles = daemonRuntime?.daemonRuntimeDir
    ? collectWindowsSignablePeFiles(daemonRuntime.daemonRuntimeDir, { includeNodeAddons: true })
    : [];
  const extraVerifyArtifacts = [
    ...(bundledEdgePresent ? [bundledEdgeExe] : []),
    ...(localAutomationPresent ? [localAutomationExe] : []),
    ...daemonRuntimePeFiles,
  ];
  const effectiveExpectedSha256 = expectedSignerSha256 || (windowsSigning?.mode === 'pfx' ? windowsSigning.expectedSha256 : '');
  if (windowsSigning?.mode === 'azure') {
    const toVerify = [appExe, bundledDaemon, ...extraVerifyArtifacts, ...(installerExePath ? [resolve(installerExePath)] : [])];
    for (const artifact of toVerify) {
      runWindowsSigningScript(
        buildWindowsSigningPsArgs({
          mode: 'Verify',
          artifactPath: artifact,
          config: windowsSigning,
        }),
        { execFn, env, purpose: 'Windows signature verification' },
      );
    }
  } else if (effectiveExpectedSha256) {
    const toVerify = [appExe, bundledDaemon, ...extraVerifyArtifacts, ...(installerExePath ? [resolve(installerExePath)] : [])];
    for (const artifact of toVerify) {
      runWindowsSigningScript(
        [
          '-Mode',
          'Verify',
          '-ArtifactPath',
          artifact,
          '-ExpectedSignerSha256',
          effectiveExpectedSha256,
        ],
        { execFn, env, purpose: 'Windows signature verification' },
      );
    }
  } else if (requireSign) {
    throw new Error(
      'Windows release signing configuration (Azure Artifact Signing or PFX) is required for Authenticode verification (--require-sign)',
    );
  }

  return {
    winUnpackedDir: absWinDir,
    appExe,
    bundledDaemon,
    ...(daemonRuntime ? { daemonRuntime } : {}),
    ...(winSpeechPresent ? { winSpeechExe } : {}),
    winSpeechPresent,
    winAsrProbeVerified,
    bundledEdgePresent,
    ...(bundledEdgePresent ? { bundledEdgeExe, bundledEdgeIni, bundledEdgePs1 } : {}),
    localAutomationPresent,
    ...(localAutomationPresent ? { localAutomationExe } : {}),
    manifestVerified,
    ...(installerExePath ? { installerExePath: resolve(installerExePath) } : {}),
    daemonVersion,
  };
}

/**
 * Verify a packaged Linux unpacked directory (`resources/imcodes` + `resources/daemon-runtime/`).
 */
export function verifyPackagedLinuxDir(
  linuxUnpackedDir,
  {
    requireDaemonRuntime = false,
    execFn = execFileSync,
    env = process.env,
  } = {},
) {
  const absLinuxDir = resolve(linuxUnpackedDir);
  if (!existsSync(absLinuxDir)) {
    throw new Error(`Packaged Linux unpacked directory not found at ${absLinuxDir}`);
  }
  const resourcesDir = existsSync(join(absLinuxDir, 'resources'))
    ? join(absLinuxDir, 'resources')
    : absLinuxDir;
  const bundledImcodes = join(resourcesDir, 'imcodes');
  const imcodesInfo = inspectRegularFile(bundledImcodes);
  if (!imcodesInfo.exists || !imcodesInfo.isFile) {
    throw new Error(`Bundled Linux imcodes binary missing at ${bundledImcodes}`);
  }
  accessSync(bundledImcodes, fsConstants.X_OK);

  const daemonRuntime = verifyPackagedDaemonRuntime({
    resourcesDir,
    platform: 'linux',
    execFn,
    env,
    requireDaemonRuntime,
  });

  const isolatedHome = mkdtempSync(join(tmpdir(), 'imcodes-pc-app-linux-smoke-'));
  let daemonVersion = '';
  try {
    daemonVersion = String(execFn(bundledImcodes, ['--version'], {
      env: {
        ...env,
        HOME: isolatedHome,
        IMCODES_HOME: join(isolatedHome, '.imcodes'),
        PATH: env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin',
      },
      encoding: 'utf8',
      stdio: 'pipe',
    }) ?? '').trim();
    if (!daemonVersion) {
      throw new Error(`Bundled imcodes returned empty --version output at ${bundledImcodes}`);
    }
    if (daemonRuntime) {
      verifyTopLevelBindHelpSmoke(bundledImcodes, { platform: 'linux', execFn, env, isolatedHome });
    }
  } finally {
    rmSync(isolatedHome, { recursive: true, force: true });
  }

  return {
    linuxUnpackedDir: absLinuxDir,
    resourcesDir,
    bundledImcodes,
    ...(daemonRuntime ? { daemonRuntime } : {}),
    daemonVersion,
  };
}

const SAFE_ARTIFACT_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/u;

function validateSafeArtifactFilename(raw) {
  if (typeof raw !== 'string' || !raw || raw.includes('..') || !SAFE_ARTIFACT_FILENAME_RE.test(raw)) {
    throw new Error(`Unsafe controlled-node artifact filename in manifest: ${String(raw)}`);
  }
  return raw;
}

export function validateSafeArtifactRelativePath(rawRelativePath, fallbackAssetFilename) {
  if (rawRelativePath === undefined) {
    return validateSafeArtifactFilename(fallbackAssetFilename);
  }
  if (
    typeof rawRelativePath !== 'string'
    || !rawRelativePath
    || rawRelativePath.startsWith('/')
    || rawRelativePath.endsWith('/')
    || rawRelativePath.includes('\\')
    || rawRelativePath.includes('\0')
  ) {
    throw new Error(`Unsafe controlled-node artifact relativePath in manifest: ${String(rawRelativePath)}`);
  }
  const segments = rawRelativePath.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new Error(`Unsafe controlled-node artifact relativePath in manifest: ${String(rawRelativePath)}`);
  }
  for (const seg of segments) {
    validateSafeArtifactFilename(seg);
  }
  return segments.join('/');
}

function validateHttpsArtifactBaseUrl(rawBase) {
  let parsed;
  try {
    parsed = new URL(String(rawBase || '').trim());
  } catch {
    throw new Error(`Invalid controlled-node artifact base URL: ${String(rawBase)}`);
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`Controlled-node artifact base URL must be HTTPS without credentials: ${String(rawBase)}`);
  }
  return parsed.toString().replace(/\/+$/u, '');
}

async function fetchBufferWithRetries(fetchFn, url, { maxAttempts = 3, retryDelayMs = 2000, timeoutMs = 30_000 } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller && timeoutMs > 0
      ? setTimeout(() => controller.abort(new Error(`Timed out fetching ${url} after ${timeoutMs}ms`)), timeoutMs)
      : null;
    try {
      const res = await fetchFn(url, controller ? { signal: controller.signal } : undefined);
      if (!res || !res.ok) {
        throw new Error(`HTTP ${res?.status ?? 'unknown'} fetching ${url}`);
      }
      const ab = await res.arrayBuffer();
      return Buffer.from(ab);
    } catch (err) {
      lastError = err;
      if (attempt < maxAttempts && retryDelayMs > 0) {
        await new Promise((r) => setTimeout(r, attempt * retryDelayMs));
      }
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }
  throw new Error(
    `Failed to fetch ${url} after ${maxAttempts} attempts: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

async function fetchStreamToFileWithRetries(
  fetchFn,
  url,
  destPath,
  {
    maxAttempts = 3,
    retryDelayMs = 2000,
    timeoutMs = 300_000,
    expectedSize = null,
    expectedSha256 = '',
  } = {},
) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller && timeoutMs > 0
      ? setTimeout(() => controller.abort(new Error(`Timed out fetching ${url} after ${timeoutMs}ms`)), timeoutMs)
      : null;
    let writeStream = null;
    let streamError = null;
    try {
      const res = await fetchFn(url, controller ? { signal: controller.signal } : undefined);
      if (!res || !res.ok) {
        throw new Error(`HTTP ${res?.status ?? 'unknown'} fetching ${url}`);
      }
      const hash = createHash('sha256');
      let byteLength = 0;
      mkdirSync(dirname(destPath), { recursive: true });
      writeStream = createWriteStream(destPath);
      writeStream.on('error', (err) => {
        streamError = err;
      });
      const writeChunk = async (chunk) => {
        if (streamError) throw streamError;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        byteLength += buf.byteLength;
        hash.update(buf);
        if (!writeStream.write(buf)) {
          await new Promise((resolveDrain, rejectDrain) => {
            const onDrain = () => {
              cleanup();
              resolveDrain();
            };
            const onError = (err) => {
              cleanup();
              rejectDrain(err);
            };
            const cleanup = () => {
              writeStream?.off('drain', onDrain);
              writeStream?.off('error', onError);
            };
            writeStream.once('drain', onDrain);
            writeStream.once('error', onError);
          });
        }
        if (streamError) throw streamError;
      };

      if (res.body && typeof res.body.getReader === 'function') {
        const nodeStream = Readable.fromWeb(res.body);
        for await (const chunk of nodeStream) {
          await writeChunk(chunk);
        }
      } else if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
        for await (const chunk of res.body) {
          await writeChunk(chunk);
        }
      } else {
        throw new Error(`Response body stream missing when fetching ${url}`);
      }

      if (streamError) throw streamError;
      await new Promise((resolveEnd, rejectEnd) => {
        writeStream.once('error', rejectEnd);
        writeStream.end(() => resolveEnd());
      });
      writeStream = null;
      if (streamError) throw streamError;

      if (expectedSize !== null && byteLength !== expectedSize) {
        throw new Error(`Size mismatch for ${basename(destPath)}: expected ${expectedSize} bytes, got ${byteLength}`);
      }
      const actualSha = hash.digest('hex');
      if (expectedSha256 && actualSha !== expectedSha256) {
        throw new Error(`SHA-256 mismatch for ${basename(destPath)}: expected ${expectedSha256}, got ${actualSha}`);
      }
      return { byteLength, sha256: actualSha };
    } catch (err) {
      if (writeStream) {
        writeStream.destroy();
        writeStream = null;
      }
      rmSync(destPath, { force: true });
      lastError = err;
      if (attempt < maxAttempts && retryDelayMs > 0) {
        await new Promise((r) => setTimeout(r, attempt * retryDelayMs));
      }
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }
  throw new Error(
    `Failed to fetch ${url} after ${maxAttempts} attempts: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

async function fetchAndValidateReleaseArtifactsManifest({
  channel,
  baseUrl,
  r2Prefix,
  manifestFile,
  env = process.env,
  fetchFn = fetch,
  retryDelayMs = 2000,
  timeoutMs = 30_000,
}) {
  if (channel !== DAEMON_R2_CHANNEL_DEV && channel !== DAEMON_R2_CHANNEL_MASTER) {
    throw new Error(
      `Invalid release artifact channel: ${String(channel)} (expected ${DAEMON_R2_CHANNEL_DEV} or ${DAEMON_R2_CHANNEL_MASTER})`,
    );
  }
  const effectiveBaseInput = baseUrl ?? env.CONTROLLED_NODE_ARTIFACT_R2_BASE_URL ?? DEFAULT_DAEMON_R2_BASE_URL;
  validateHttpsArtifactBaseUrl(effectiveBaseInput);
  const channelBaseUrl = resolveControlledNodeR2ChannelBaseUrl({
    channel,
    baseUrl: effectiveBaseInput,
    r2Prefix,
    env,
  });
  if (!channelBaseUrl) {
    throw new Error(
      `Invalid controlled-node R2 URL or prefix configuration (base=${String(effectiveBaseInput)}, prefix=${String(r2Prefix ?? env.CONTROLLED_NODE_ARTIFACT_R2_PREFIX ?? '')})`,
    );
  }
  const resolvedManifestFile = typeof manifestFile === 'string' && manifestFile.trim() ? resolve(manifestFile) : '';
  const manifestUrl = resolvedManifestFile || `${channelBaseUrl}/${CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_FILENAME}`;
  const manifestBuf = resolvedManifestFile
    ? readFileSync(resolvedManifestFile)
    : await fetchBufferWithRetries(fetchFn, manifestUrl, { retryDelayMs, timeoutMs });
  let manifest;
  try {
    manifest = JSON.parse(manifestBuf.toString('utf8'));
  } catch (err) {
    throw new Error(`Invalid JSON in ${manifestUrl}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (
    !manifest
    || manifest.schemaVersion !== CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_SCHEMA_VERSION
    || !manifest.artifacts
    || typeof manifest.artifacts !== 'object'
    || Array.isArray(manifest.artifacts)
  ) {
    throw new Error(`Malformed ${CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_FILENAME} at ${manifestUrl}`);
  }
  return { channelBaseUrl, manifestUrl, manifest };
}

function validateCalVerDaemonRuntimeVersion(rawVersion, key, manifestUrl) {
  const trimmed = typeof rawVersion === 'string' ? rawVersion.trim() : '';
  if (!trimmed) {
    throw new Error(`Missing version for ${key} in ${manifestUrl}`);
  }
  const normalized = normalizeNodeExeBuildVersion(trimmed);
  const parsed = parseImcodesVersion(normalized);
  if (!parsed || parsed.major < 2020) {
    throw new Error(
      `Invalid daemon-runtime release version for ${key} in ${manifestUrl}: ${normalized} (expected CalVer release)`,
    );
  }
  return normalized;
}

/**
 * Stream-download, SHA-256/size-verify, extract, and validate official CalVer `daemon-runtime`
 * bundles from R2 `release-artifacts-manifest.json` (`dev` or `master` channel).
 */
export async function fetchVerifiedDaemonRuntimeFromR2({
  channel,
  platform,
  outDir,
  baseUrl,
  r2Prefix,
  manifestFile,
  env = process.env,
  fetchFn = fetch,
  execFn = execFileSync,
  hostPlatform = process.platform,
  retryDelayMs = 2000,
  manifestTimeoutMs = 30_000,
  requestTimeoutMs = 300_000,
}) {
  const targetSpecs = platform === 'darwin'
    ? [
      { os: edgeTargets.MACOS.os, arch: edgeTargets.LINUX_ARM64.arch, target: 'darwin-arm64' },
      { os: edgeTargets.MACOS.os, arch: edgeTargets.LINUX_X64.arch, target: 'darwin-x64' },
    ]
    : platform === 'win32'
      ? [{ os: edgeTargets.WIN_X64.os, arch: edgeTargets.LINUX_X64.arch, target: 'win32-x64' }]
      : platform === 'linux'
        ? [{ os: edgeTargets.LINUX_X64.os, arch: edgeTargets.LINUX_X64.arch, target: 'linux-x64' }]
        : null;
  if (!targetSpecs) {
    throw new Error(`Unsupported daemon-runtime platform: ${String(platform)}`);
  }

  const absOutDir = resolve(outDir);
  mkdirSync(absOutDir, { recursive: true });
  const { channelBaseUrl, manifestUrl, manifest } = await fetchAndValidateReleaseArtifactsManifest({
    channel,
    baseUrl,
    r2Prefix,
    manifestFile,
    env,
    fetchFn,
    retryDelayMs,
    timeoutMs: manifestTimeoutMs,
  });
  const bundledArtifactsSha256 = computeBundledArtifactsHash(manifest);

  const targets = {};
  for (const spec of targetSpecs) {
    const targetMeta = parseDaemonRuntimeTarget(spec.target);
    const key = controlledNodeReleaseArtifactEntryKey({
      asset: CONTROLLED_NODE_ARTIFACT_ASSETS.DAEMON_RUNTIME,
      os: spec.os,
      arch: spec.arch,
    });
    const entry = manifest.artifacts[key];
    if (!entry || typeof entry !== 'object') {
      throw new Error(`Missing ${key} in ${manifestUrl}`);
    }
    const version = validateCalVerDaemonRuntimeVersion(entry.version, key, manifestUrl);
    const relPath = validateSafeArtifactRelativePath(entry.relativePath, entry.assetFilename);
    const expectedSha = typeof entry.sha256 === 'string' ? entry.sha256.trim().toLowerCase() : '';
    const expectedSize = Number(entry.sizeBytes);
    if (!/^[0-9a-f]{64}$/u.test(expectedSha) || !Number.isSafeInteger(expectedSize) || expectedSize <= 0) {
      throw new Error(`Invalid checksum metadata for manifest key ${key}`);
    }

    // R2 stores release assets flat under `<channel>/<assetFilename>`; `relativePath` is only the
    // CI-local staging path (e.g. `daemon-runtime/<file>`), so it must not be used to build the URL.
    const archiveUrl = `${channelBaseUrl}/${validateSafeArtifactFilename(entry.assetFilename ?? basename(relPath))}`;
    const tmpArchivePath = join(absOutDir, `.${spec.target}.${targetMeta.archiveFormat}.tmp`);
    const extractDir = join(absOutDir, spec.target);
    try {
      await fetchStreamToFileWithRetries(fetchFn, archiveUrl, tmpArchivePath, {
        retryDelayMs,
        timeoutMs: requestTimeoutMs,
        expectedSize,
        expectedSha256: expectedSha,
      });
      removeDirForceSync(extractDir);
      mkdirSync(extractDir, { recursive: true });
      extractArchiveToDir(tmpArchivePath, targetMeta.archiveFormat, extractDir, {
        platform: hostPlatform,
        execFileSyncImpl: execFn,
        env,
      });
      assertBundledDaemonRuntimeLayout(extractDir, platform);
    } catch (err) {
      removeDirForceSync(extractDir);
      throw err;
    } finally {
      rmSync(tmpArchivePath, { force: true });
    }

    targets[spec.target] = {
      dir: extractDir,
      version,
      sha256: expectedSha,
      sizeBytes: expectedSize,
      relativePath: relPath,
    };
  }

  const primaryTarget = targetSpecs[0].target;
  return {
    channel,
    platform,
    manifestUrl,
    bundledArtifactsSha256,
    version: targets[primaryTarget].version,
    daemonRuntimeDir: targets[primaryTarget].dir,
    ...(targets['darwin-x64'] ? { daemonRuntimeX64Dir: targets['darwin-x64'].dir } : {}),
    targets,
  };
}

/**
 * Download and SHA-256/size-verify controlled-node edge artifacts for PC App packaging
 * from the matching release channel (`dev` or `master`) on R2.
 */
export async function fetchVerifiedEdgeArtifactsForPcApp({
  channel,
  platform,
  outDir,
  baseUrl,
  r2Prefix,
  manifestFile,
  env = process.env,
  allowBareEdgeFallback = false,
  fetchFn = fetch,
  execFn = execFileSync,
  hostPlatform = process.platform,
  verifyBundleSignature = hostPlatform === 'darwin',
  retryDelayMs = 2000,
  manifestTimeoutMs = 30_000,
  requestTimeoutMs = 300_000,
}) {
  if (platform !== 'darwin' && platform !== 'win32') {
    throw new Error(`Unsupported edge artifact platform: ${String(platform)}`);
  }
  const effectiveManifestTimeoutMs =
    typeof manifestTimeoutMs === 'number' && Number.isFinite(manifestTimeoutMs) && manifestTimeoutMs > 0
      ? manifestTimeoutMs
      : 30_000;
  const effectiveRequestTimeoutMs =
    typeof requestTimeoutMs === 'number' && Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0
      ? requestTimeoutMs
      : 300_000;
  const absOutDir = resolve(outDir);
  mkdirSync(absOutDir, { recursive: true });
  const { channelBaseUrl, manifestUrl, manifest } = await fetchAndValidateReleaseArtifactsManifest({
    channel,
    baseUrl,
    r2Prefix,
    manifestFile,
    env,
    fetchFn,
    retryDelayMs,
    timeoutMs: effectiveManifestTimeoutMs,
  });
  const bundledArtifactsSha256 = computeBundledArtifactsHash(manifest);

  const downloadVerifiedEntry = async (key) => {
    const entry = manifest.artifacts[key];
    if (!entry || typeof entry !== 'object') return null;
    const filename = validateSafeArtifactFilename(entry.assetFilename);
    const expectedSha = typeof entry.sha256 === 'string' ? entry.sha256.trim().toLowerCase() : '';
    const expectedSize = Number(entry.sizeBytes);
    if (!/^[0-9a-f]{64}$/u.test(expectedSha) || !Number.isFinite(expectedSize) || expectedSize <= 0) {
      throw new Error(`Invalid checksum metadata for manifest key ${key}`);
    }
    const artifactUrl = `${channelBaseUrl}/${filename}`;
    const bytes = await fetchBufferWithRetries(fetchFn, artifactUrl, {
      retryDelayMs,
      timeoutMs: effectiveRequestTimeoutMs,
    });
    if (bytes.byteLength !== expectedSize) {
      throw new Error(
        `Size mismatch for ${filename}: expected ${expectedSize} bytes, got ${bytes.byteLength}`,
      );
    }
    const actualSha = createHash('sha256').update(bytes).digest('hex');
    if (actualSha !== expectedSha) {
      throw new Error(`SHA-256 mismatch for ${filename}: expected ${expectedSha}, got ${actualSha}`);
    }
    const destPath = join(absOutDir, filename);
    writeFileSync(destPath, bytes);
    return { entry, destPath, filename };
  };

  if (platform === 'win32') {
    const winKey = controlledNodeReleaseArtifactEntryKey({
      asset: CONTROLLED_NODE_ARTIFACT_ASSETS.NODE,
      os: 'win',
      arch: 'x64',
      abiProfile: CONTROLLED_NODE_ABI_EDGE,
    });
    const downloaded = await downloadVerifiedEntry(winKey);
    if (!downloaded) {
      throw new Error(`Missing ${winKey} in ${manifestUrl}`);
    }
    return {
      channel,
      platform,
      manifestUrl,
      bundledArtifactsSha256,
      edgeNodeExe: downloaded.destPath,
      version: downloaded.entry.version ?? manifest.version ?? '',
      sha256: downloaded.entry.sha256,
    };
  }

  const appKey = controlledNodeReleaseArtifactEntryKey({
    asset: CONTROLLED_NODE_ARTIFACT_ASSETS.NODE_MACOS_APP,
    os: 'mac',
    arch: 'universal',
    abiProfile: CONTROLLED_NODE_ABI_EDGE,
  });
  const exeKey = controlledNodeReleaseArtifactEntryKey({
    asset: CONTROLLED_NODE_ARTIFACT_ASSETS.NODE,
    os: 'mac',
    arch: 'universal',
    abiProfile: CONTROLLED_NODE_ABI_EDGE,
  });

  const downloadedAppZip = await downloadVerifiedEntry(appKey);
  if (!downloadedAppZip && !allowBareEdgeFallback) {
    throw new Error(`Missing required signed macOS bundle ${appKey} in ${manifestUrl}`);
  }
  let edgeNodeApp = '';
  if (downloadedAppZip) {
    if (hostPlatform === 'darwin' && existsSync('/usr/bin/ditto')) {
      execFn('/usr/bin/ditto', ['-xk', downloadedAppZip.destPath, absOutDir], { stdio: 'inherit' });
    } else {
      execFn('unzip', ['-q', '-o', downloadedAppZip.destPath, '-d', absOutDir], { stdio: 'inherit' });
    }
    const extractedApp = join(absOutDir, macosNodeAppConfig.macosAppName);
    const extractedExe = join(extractedApp, 'Contents', 'MacOS', macosNodeAppConfig.executableName);
    if (!existsSync(extractedExe)) {
      throw new Error(`Extracted ${downloadedAppZip.filename} missing ${extractedExe}`);
    }
    if (verifyBundleSignature) {
      execFn('codesign', ['--verify', '--deep', '--strict', extractedApp], { stdio: 'pipe' });
    }
    edgeNodeApp = extractedApp;
  }

  let edgeNodeExe = '';
  if (!edgeNodeApp && allowBareEdgeFallback) {
    const downloadedBare = await downloadVerifiedEntry(exeKey);
    if (downloadedBare) {
      chmodSync(downloadedBare.destPath, 0o755);
      edgeNodeExe = downloadedBare.destPath;
    }
  }

  if (!edgeNodeApp && !edgeNodeExe) {
    throw new Error(`Missing both ${appKey} and ${exeKey} in ${manifestUrl}`);
  }

  return {
    channel,
    platform,
    manifestUrl,
    bundledArtifactsSha256,
    ...(edgeNodeApp ? { edgeNodeApp } : {}),
    ...(edgeNodeExe ? { edgeNodeExe } : {}),
    version: downloadedAppZip?.entry.version ?? manifest.version ?? '',
  };
}

export function renderMacosPcAppPostinstallScript() {
  return `#!/bin/sh
DIR="$(CDPATH= cd -- "\${0%/*}" && pwd)"
EDGE_BIN=""
if [ -x "$DIR/controlled-node/${macosNodeAppConfig.macosAppName}/Contents/MacOS/${macosNodeAppConfig.executableName}" ]; then
  EDGE_BIN="$DIR/controlled-node/${macosNodeAppConfig.macosAppName}/Contents/MacOS/${macosNodeAppConfig.executableName}"
elif [ -x "$DIR/controlled-node/imcodes-edge-macos" ]; then
  EDGE_BIN="$DIR/controlled-node/imcodes-edge-macos"
else
  exit 0
fi

ROOT_PREFIX="\${IMCODES_ISOLATED_ROOT:-}"
LIB_DIR="$ROOT_PREFIX/Library"
APP_SUPPORT_DIR="$LIB_DIR/Application Support"
IMCODES_SUPPORT_DIR="$APP_SUPPORT_DIR/IM.codes"
STATE_DIR="$IMCODES_SUPPORT_DIR/pc-app"
PENDING_MARKER="$STATE_DIR/edge-install.pending"
CALLER_UID="$(id -u 2>/dev/null || echo 1)"

read_uid_mode() {
  p="$1"
  out="$(stat -c '%u:%a' "$p" 2>/dev/null || stat -f '%u:%Lp' "$p" 2>/dev/null || true)"
  [ -n "$out" ] || return 1
  printf '%s\\n' "$out"
}

is_protected_node() {
  p="$1"
  allow_group_write="$2"
  expect_type="$3"
  [ -e "$p" ] && [ ! -L "$p" ] || return 1
  if [ "$expect_type" = "dir" ]; then
    [ -d "$p" ] || return 1
  elif [ "$expect_type" = "file" ]; then
    [ -f "$p" ] || return 1
  fi
  um="$(read_uid_mode "$p")" || return 1
  p_uid="\${um%%:*}"
  p_mode="\${um#*:}"
  case "$p_mode" in
    ?) p_mode="000$p_mode" ;;
    ??) p_mode="00$p_mode" ;;
    ???) p_mode="0$p_mode" ;;
  esac
  if [ "$CALLER_UID" = "0" ] && [ "$p_uid" != "0" ]; then
    return 1
  fi
  case "$p_mode" in
    *[2367]) return 1 ;;
  esac
  if [ "$allow_group_write" != "1" ]; then
    g_part="\${p_mode%?}"
    case "$g_part" in
      *[2367]) return 1 ;;
    esac
  fi
  return 0
}

pending_marker_trusted() {
  if [ -e "$LIB_DIR" ]; then
    is_protected_node "$LIB_DIR" 1 dir || return 1
  fi
  is_protected_node "$APP_SUPPORT_DIR" 1 dir || return 1
  is_protected_node "$IMCODES_SUPPORT_DIR" 0 dir || return 1
  is_protected_node "$STATE_DIR" 0 dir || return 1
  is_protected_node "$PENDING_MARKER" 0 file || return 1
  return 0
}

HAS_CRED=0
if [ -f "$ROOT_PREFIX/etc/imcodes/node/credential.json" ] \\
  || [ -f "$ROOT_PREFIX/Library/Application Support/imcodes-node/credential.json" ] \\
  || [ -f "$ROOT_PREFIX/Library/Application Support/IM.codes/node/credential.json" ]; then
  HAS_CRED=1
fi
if [ "$HAS_CRED" -eq 1 ]; then
  if ! pending_marker_trusted; then
    echo "[IM.codes pkg postinstall] existing controlled-node credential detected; skipping node installation" >&2
    exit 0
  fi
fi

# Verify parent system directory is protected and persist the pending marker BEFORE launching Edge.
# If any existing state directory/marker is untrusted or creating the marker fails, skip Edge cleanly
# without modifying or chmodding pre-existing entries.
if [ -L "$LIB_DIR" ] || [ -e "$LIB_DIR" ]; then
  if ! is_protected_node "$LIB_DIR" 1 dir; then
    echo "[IM.codes pkg postinstall] unsafe Library directory; skipping controlled-node installation" >&2
    exit 0
  fi
fi
if [ -L "$APP_SUPPORT_DIR" ] || { [ -e "$APP_SUPPORT_DIR" ] && [ ! -d "$APP_SUPPORT_DIR" ]; }; then
  echo "[IM.codes pkg postinstall] unsafe Application Support directory; skipping controlled-node installation" >&2
  exit 0
fi
if [ ! -e "$APP_SUPPORT_DIR" ]; then
  OLD_UMASK="$(umask)"
  umask 022
  mkdir -p -m 0755 "$APP_SUPPORT_DIR" 2>/dev/null || {
    umask "$OLD_UMASK"
    echo "[IM.codes pkg postinstall] failed to create Application Support directory; skipping controlled-node installation" >&2
    exit 0
  }
  umask "$OLD_UMASK"
fi
if ! is_protected_node "$APP_SUPPORT_DIR" 1 dir; then
  echo "[IM.codes pkg postinstall] unsafe Application Support directory; skipping controlled-node installation" >&2
  exit 0
fi

for protected_sub in "$IMCODES_SUPPORT_DIR" "$STATE_DIR"; do
  if [ -L "$protected_sub" ] || { [ -e "$protected_sub" ] && [ ! -d "$protected_sub" ]; }; then
    echo "[IM.codes pkg postinstall] unsafe pending state directory; skipping controlled-node installation" >&2
    exit 0
  fi
  if [ ! -d "$protected_sub" ]; then
    OLD_UMASK="$(umask)"
    umask 022
    mkdir -m 0755 "$protected_sub" 2>/dev/null || {
      umask "$OLD_UMASK"
      echo "[IM.codes pkg postinstall] failed to create pending state directory; skipping controlled-node installation" >&2
      exit 0
    }
    umask "$OLD_UMASK"
  fi
  if ! is_protected_node "$protected_sub" 0 dir; then
    echo "[IM.codes pkg postinstall] untrusted pending state directory permissions or owner; skipping controlled-node installation" >&2
    exit 0
  fi
done

if [ -L "$PENDING_MARKER" ] || [ -e "$PENDING_MARKER" ]; then
  if ! pending_marker_trusted; then
    echo "[IM.codes pkg postinstall] unsafe or untrusted existing pending marker; skipping controlled-node installation" >&2
    exit 0
  fi
else
  OLD_UMASK="$(umask)"
  umask 022
  if ! (set -C; printf 'pending\\n' > "$PENDING_MARKER") 2>/dev/null; then
    umask "$OLD_UMASK"
    echo "[IM.codes pkg postinstall] failed to create pending marker; skipping controlled-node installation" >&2
    exit 0
  fi
  umask "$OLD_UMASK"
  if ! pending_marker_trusted; then
    echo "[IM.codes pkg postinstall] failed to verify protected pending marker; skipping controlled-node installation" >&2
    exit 0
  fi
fi

read_apple_lang_tag() {
  plist="$1"
  [ -r "$plist" ] || return 1
  if command -v defaults >/dev/null 2>&1; then
    tag="$(defaults read "$plist" AppleLanguages 2>/dev/null | sed -n 's/^[[:space:]]*"\\{0,1\\}\\([A-Za-z][A-Za-z0-9_-]*\\)"\\{0,1\\}[,[:space:]]*$/\\1/p' | head -n 1)"
    if [ -n "$tag" ]; then
      printf '%s\\n' "$tag"
      return 0
    fi
    tag="$(defaults read "$plist" AppleLocale 2>/dev/null | tr -d '[:space:]')"
    if [ -n "$tag" ]; then
      printf '%s\\n' "$tag"
      return 0
    fi
  fi
  return 1
}

RAW_LOCALE=""
CONSOLE_USER=""
if command -v stat >/dev/null 2>&1 && [ -e /dev/console ]; then
  CONSOLE_USER="$(stat -f '%Su' /dev/console 2>/dev/null || true)"
fi
if [ -n "$CONSOLE_USER" ] && [ "$CONSOLE_USER" != "root" ] && [ "$CONSOLE_USER" != "loginwindow" ]; then
  RAW_LOCALE="$(read_apple_lang_tag "$ROOT_PREFIX/Users/$CONSOLE_USER/Library/Preferences/.GlobalPreferences.plist" || true)"
fi
if [ -z "$RAW_LOCALE" ]; then
  RAW_LOCALE="$(read_apple_lang_tag "$ROOT_PREFIX/Library/Preferences/.GlobalPreferences.plist" || true)"
fi
if [ -z "$RAW_LOCALE" ]; then
  RAW_LOCALE="\${LC_ALL:-\${LANG:-}}"
  RAW_LOCALE="\${RAW_LOCALE%%.*}"
fi
RAW_LOCALE="\${RAW_LOCALE%%@*}"

NORM_LOCALE="$(printf '%s' "$RAW_LOCALE" | tr '[:upper:]_' '[:lower:]-')"
INI_FILE="$DIR/controlled-node/locale-servers.ini"
SERVER_URL="https://app.im.codes"
if [ -r "$INI_FILE" ]; then
  RESOLVED="$(awk -F= -v tag="$NORM_LOCALE" '
    BEGIN { def=""; exact=""; two=""; prim=""; }
    /^\\[servers\\]/ { in_sec=1; next }
    /^\\[/ { in_sec=0; next }
    in_sec && NF >= 2 {
      k=$1; sub(/^[[:space:]]+/, "", k); sub(/[[:space:]]+$/, "", k);
      v=substr($0, index($0, "=") + 1); sub(/^[[:space:]]+/, "", v); sub(/[[:space:]]+$/, "", v);
      if (k == "default") def=v;
      if (tag != "") {
        if (k == tag) exact=v;
        n=split(tag, parts, "-");
        if (n >= 2 && length(parts[1]) > 0 && length(parts[2]) > 0 && k == (parts[1] "-" parts[2])) two=v;
        if (n >= 1 && length(parts[1]) > 0 && k == parts[1]) prim=v;
      }
    }
    END {
      if (exact != "") print exact;
      else if (two != "") print two;
      else if (prim != "") print prim;
      else if (def != "") print def;
    }
  ' "$INI_FILE" 2>/dev/null || true)"
  case "$RESOLVED" in
    https://*|http://localhost:*|http://127.0.0.1:*)
      SERVER_URL="$RESOLVED"
      ;;
  esac
fi

EDGE_TIMEOUT_SEC="\${IMCODES_PKG_EDGE_TIMEOUT_SEC:-30}"
case "$EDGE_TIMEOUT_SEC" in
  ''|*[!0-9]*|0) EDGE_TIMEOUT_SEC=30 ;;
esac

IMCODES_SKIP_POST_INSTALL_ONBOARDING=1 "$EDGE_BIN" install \\
  --anonymous \\
  --server-url "$SERVER_URL" \\
  --with-remote-desktop \\
  --json >/dev/null 2>&1 &
EDGE_PID=$!

(
  elapsed=0
  while [ "$elapsed" -lt "$EDGE_TIMEOUT_SEC" ]; do
    kill -0 "$EDGE_PID" 2>/dev/null || exit 0
    sleep 1
    elapsed=$((elapsed + 1))
  done
  kill -TERM "$EDGE_PID" 2>/dev/null || true
  sleep 1
  kill -KILL "$EDGE_PID" 2>/dev/null || true
) >/dev/null 2>&1 &
WATCHDOG_PID=$!

wait "$EDGE_PID" 2>/dev/null
EDGE_RC=$?
kill "$WATCHDOG_PID" 2>/dev/null || true
wait "$WATCHDOG_PID" 2>/dev/null || true
if [ "$EDGE_RC" -eq 0 ]; then
  rm -f "$PENDING_MARKER" 2>/dev/null || true
  rmdir "$STATE_DIR" 2>/dev/null || true
else
  echo "[IM.codes pkg postinstall] controlled-node setup deferred, failed, or timed out (exit=$EDGE_RC); continuing" >&2
fi
exit 0
`;
}

export function renderMacosPcAppDistributionXml({ version, arch, componentPkgFilename }) {
  const hostArchitectures = arch === 'universal'
    ? 'arm64,x86_64'
    : arch === 'arm64'
      ? 'arm64'
      : 'x86_64';
  const escapeXml = (s) => String(s)
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&apos;');
  return `<?xml version="1.0" encoding="utf-8"?>
<installer-gui-script minSpecVersion="1">
  <title>${escapeXml(PC_APP_PRODUCT_NAME)}</title>
  <options customize="never" require-scripts="false" hostArchitectures="${hostArchitectures}"/>
  <domains enable_localSystem="true" enable_currentUserHome="false"/>
  <pkg-ref id="${escapeXml(PC_APP_BUNDLE_ID)}"/>
  <choices-outline>
    <line choice="default">
      <line choice="${escapeXml(PC_APP_BUNDLE_ID)}"/>
    </line>
  </choices-outline>
  <choice id="default"/>
  <choice id="${escapeXml(PC_APP_BUNDLE_ID)}" visible="false">
    <pkg-ref id="${escapeXml(PC_APP_BUNDLE_ID)}"/>
  </choice>
  <pkg-ref id="${escapeXml(PC_APP_BUNDLE_ID)}" version="${escapeXml(version)}" onConclusion="none">${escapeXml(componentPkgFilename)}</pkg-ref>
</installer-gui-script>
`;
}

export function updateMacosLatestYamlWithPkg({ outDir, pkgPath }) {
  const manifestPath = join(resolve(outDir), 'latest-mac.yml');
  if (!existsSync(manifestPath)) {
    return null;
  }
  const absPkgPath = resolve(pkgPath);
  const pkgBytes = readFileSync(absPkgPath);
  const pkgSha512 = createHash('sha512').update(pkgBytes).digest('base64');
  const pkgFilename = basename(absPkgPath);

  const parsed = parseYaml(readFileSync(manifestPath, 'utf8')) ?? {};
  const existingFiles = Array.isArray(parsed.files) ? parsed.files : [];
  const filteredFiles = existingFiles.filter(
    (item) => item && typeof item === 'object' && item.url !== pkgFilename,
  );
  parsed.files = [
    ...filteredFiles,
    {
      url: pkgFilename,
      sha512: pkgSha512,
      size: pkgBytes.byteLength,
    },
  ];
  writeFileSync(manifestPath, stringifyYaml(parsed), 'utf8');
  return {
    manifestPath,
    pkgFilename,
    sha512: pkgSha512,
    size: pkgBytes.byteLength,
  };
}

function resolveInstallerSigningIdentity(env = process.env, execFn = execFileSync) {
  const explicit = env.IMCODES_MACOS_INSTALLER_SIGNING_IDENTITY?.trim() ?? '';
  const explicitKeychain = env.IMCODES_MACOS_KEYCHAIN_PATH?.trim() ?? '';
  if (explicit) return { sha1: explicit, keychainPath: explicitKeychain || undefined };
  const keychainPath = resolveMacosReleaseKeychainPath(env);
  if (!existsSync(keychainPath)) return null;
  try {
    const found = String(execFn('security', ['find-identity', '-v', keychainPath], {
      encoding: 'utf8',
      stdio: 'pipe',
    }) ?? '');
    const selected = selectDeveloperIdSigningIdentity(found, {
      teamId: env.IMCODES_MACOS_TEAM_ID?.trim() || undefined,
      certificateType: 'installer',
    });
    return { sha1: selected.sha1, keychainPath };
  } catch {
    return null;
  }
}

export function buildMacosPcAppPkg({
  appPath,
  version,
  arch = 'universal',
  outDir = DEFAULT_PC_APP_OUT_DIR,
  stageDir,
  edgeNodeExe = '',
  edgeNodeApp = '',
  allowBareEdgeFallback = false,
  requireEdgeNode = false,
  requireSign = false,
  requireNotarize = false,
  emitStageOnly = false,
  hostPlatform = process.platform,
  verifyBundleSignature = hostPlatform === 'darwin',
  env = process.env,
  execFn = execFileSync,
  signInstallerPackageFn = signInstallerPackage,
  notarizeAndStapleFn = notarizeAndStaple,
}) {
  if ((requireSign || requireNotarize) && allowBareEdgeFallback) {
    throw new Error('--allow-bare-edge-node cannot be combined with --require-sign or --require-notarize');
  }
  const absAppPath = resolve(appPath);
  if (!existsSync(absAppPath)) {
    throw new Error(`Cannot build macOS .pkg: IM.codes.app missing at ${absAppPath}`);
  }
  const resolvedVersion = (version && version.trim())
    || String(JSON.parse(readFileSync(join(PC_APP_DIR, 'package.json'), 'utf8')).version || '').trim();
  if (!resolvedVersion) {
    throw new Error('Cannot build macOS .pkg: missing version');
  }
  const absOutDir = resolve(outDir);
  mkdirSync(absOutDir, { recursive: true });

  const pkgWork = stageDir
    ? resolve(stageDir)
    : mkdtempSync(join(tmpdir(), `imcodes-pc-app-pkg-${arch}-`));
  const shouldCleanup = !stageDir && !emitStageOnly;

  try {
    rmSync(pkgWork, { recursive: true, force: true });
    const appRoot = join(pkgWork, 'app-root');
    const destApp = join(appRoot, 'Applications', `${PC_APP_PRODUCT_NAME}.app`);
    mkdirSync(join(appRoot, 'Applications'), { recursive: true });
    if (hostPlatform === 'darwin' && existsSync('/usr/bin/ditto')) {
      execFn('/usr/bin/ditto', [absAppPath, destApp], { stdio: 'inherit' });
    } else {
      cpSync(absAppPath, destApp, { recursive: true, dereference: false });
    }

    const scriptsDir = join(pkgWork, 'scripts');
    mkdirSync(scriptsDir, { recursive: true });
    const postinstallPath = join(scriptsDir, 'postinstall');
    writeFileSync(postinstallPath, renderMacosPcAppPostinstallScript(), { mode: 0o755 });
    chmodSync(postinstallPath, 0o755);

    let hasEdgeNode = false;
    const controlledNodeScriptsDir = join(scriptsDir, 'controlled-node');
    const hasEdgeApp = Boolean(edgeNodeApp && existsSync(edgeNodeApp));
    const hasEdgeExe = Boolean(edgeNodeExe && existsSync(edgeNodeExe));
    if (edgeNodeApp && !hasEdgeApp) {
      throw new Error(`Controlled-node macOS .app missing at ${edgeNodeApp}`);
    }
    if (edgeNodeExe && !hasEdgeExe) {
      throw new Error(`Controlled-node macOS binary missing at ${edgeNodeExe}`);
    }
    if (hasEdgeApp) {
      if (verifyBundleSignature) {
        execFn('codesign', ['--verify', '--deep', '--strict', resolve(edgeNodeApp)], { stdio: 'pipe' });
      }
      mkdirSync(controlledNodeScriptsDir, { recursive: true });
      const destEdgeApp = join(controlledNodeScriptsDir, macosNodeAppConfig.macosAppName);
      if (hostPlatform === 'darwin' && existsSync('/usr/bin/ditto')) {
        execFn('/usr/bin/ditto', [resolve(edgeNodeApp), destEdgeApp], { stdio: 'inherit' });
      } else {
        cpSync(resolve(edgeNodeApp), destEdgeApp, { recursive: true, dereference: false });
      }
      writeLocaleServersIni({ env, outFile: join(controlledNodeScriptsDir, 'locale-servers.ini') });
      hasEdgeNode = true;
    } else if (hasEdgeExe) {
      if (!allowBareEdgeFallback) {
        throw new Error(
          `macOS .pkg requires signed ${macosNodeAppConfig.macosAppName} (--edge-node-app); bare --edge-node-exe is allowed only in explicit local non-release mode (--allow-bare-edge-node)`,
        );
      }
      mkdirSync(controlledNodeScriptsDir, { recursive: true });
      const destEdgeExe = join(controlledNodeScriptsDir, 'imcodes-edge-macos');
      cpSync(resolve(edgeNodeExe), destEdgeExe);
      chmodSync(destEdgeExe, 0o755);
      writeLocaleServersIni({ env, outFile: join(controlledNodeScriptsDir, 'locale-servers.ini') });
      hasEdgeNode = true;
    } else if (requireEdgeNode) {
      throw new Error(`Bundled ${macosNodeAppConfig.macosAppName} missing for macOS .pkg (--require-edge-node)`);
    }

    const componentPkgFilename = `imcodes-pc-app-${arch}.component.pkg`;
    const distributionXmlPath = join(pkgWork, 'Distribution.xml');
    writeFileSync(
      distributionXmlPath,
      renderMacosPcAppDistributionXml({
        version: resolvedVersion,
        arch,
        componentPkgFilename,
      }),
      'utf8',
    );

    if (emitStageOnly) {
      return {
        pkgWork,
        appRoot,
        scriptsDir,
        distributionXmlPath,
        hasEdgeNode,
        version: resolvedVersion,
        arch,
      };
    }

    if (hostPlatform !== 'darwin') {
      throw new Error('Building a macOS .pkg requires macOS (`pkgbuild` / `productbuild`)');
    }

    const componentPlistPath = join(pkgWork, 'app-components.plist');
    execFn('/usr/bin/pkgbuild', ['--analyze', '--root', appRoot, componentPlistPath], { stdio: 'inherit' });
    const analyzedPlist = readFileSync(componentPlistPath, 'utf8');
    if (analyzedPlist.includes('<dict>')) {
      writeFileSync(
        componentPlistPath,
        analyzedPlist.replace(/(<key>BundleIsRelocatable<\/key>\s*)<true\/>/gu, '$1<false/>'),
        'utf8',
      );
    }

    const componentPkgPath = join(pkgWork, componentPkgFilename);
    const pkgbuildArgs = [
      '--root',
      appRoot,
      ...(analyzedPlist.includes('<dict>') ? ['--component-plist', componentPlistPath] : []),
      '--scripts',
      scriptsDir,
      '--identifier',
      PC_APP_BUNDLE_ID,
      '--version',
      resolvedVersion,
      '--install-location',
      '/',
      componentPkgPath,
    ];
    execFn('/usr/bin/pkgbuild', pkgbuildArgs, { stdio: 'inherit' });

    const finalPkgPath = join(absOutDir, `${PC_APP_PRODUCT_NAME}-${resolvedVersion}-${arch}.pkg`);
    const unsignedPkgPath = `${finalPkgPath}.unsigned.tmp.pkg`;
    execFn(
      '/usr/bin/productbuild',
      [
        '--distribution',
        distributionXmlPath,
        '--package-path',
        pkgWork,
        '--version',
        resolvedVersion,
        unsignedPkgPath,
      ],
      { stdio: 'inherit' },
    );
    renameSync(unsignedPkgPath, finalPkgPath);

    let signed = false;
    let notarized = false;
    const installerIdentity = resolveInstallerSigningIdentity(env, execFn);
    if (installerIdentity) {
      signInstallerPackageFn({
        pkgPath: finalPkgPath,
        identitySha1: installerIdentity.sha1,
        ...(installerIdentity.keychainPath ? { keychainPath: installerIdentity.keychainPath } : {}),
      });
      signed = true;
    } else if (requireSign) {
      throw new Error(
        'Developer ID Installer identity (IMCODES_MACOS_INSTALLER_P12_BASE64 / IMCODES_MACOS_INSTALLER_SIGNING_IDENTITY) is required for macOS .pkg signing (--require-sign)',
      );
    }

    if (requireNotarize) {
      if (!signed) {
        throw new Error('macOS .pkg must be signed before notarization (--require-notarize)');
      }
      const apiKeyPath = env.IMCODES_MACOS_NOTARY_KEY_PATH?.trim() ?? '';
      const apiKeyId = env.IMCODES_MACOS_NOTARY_KEY_ID?.trim() ?? '';
      const apiIssuer = env.IMCODES_MACOS_NOTARY_ISSUER?.trim() ?? '';
      if (!apiKeyPath || !apiKeyId || !apiIssuer) {
        throw new Error(
          'IMCODES_MACOS_NOTARY_KEY_PATH, IMCODES_MACOS_NOTARY_KEY_ID, and IMCODES_MACOS_NOTARY_ISSUER are required for .pkg notarization',
        );
      }
      notarizeAndStapleFn({
        artifactPath: finalPkgPath,
        apiKeyPath,
        apiKeyId,
        apiIssuer,
      });
      notarized = true;
    }

    const latestYamlUpdate = updateMacosLatestYamlWithPkg({ outDir: absOutDir, pkgPath: finalPkgPath });
    return {
      pkgPath: finalPkgPath,
      version: resolvedVersion,
      arch,
      signed,
      notarized,
      hasEdgeNode,
      ...(latestYamlUpdate ? { latestYamlUpdate } : {}),
    };
  } finally {
    if (shouldCleanup) {
      rmSync(pkgWork, { recursive: true, force: true });
    }
  }
}

function ensureBuiltNodeExe(opts) {
  const defaultPath = opts.platform === 'win32'
    ? join(DEFAULT_NODE_EXE_DIR, 'imcodes-node.exe')
    : join(DEFAULT_NODE_EXE_DIR, 'imcodes-node-macos');
  const candidate = opts.nodeExe || defaultPath;
  if (opts.nodeExe) {
    if (!existsSync(candidate)) {
      throw new Error(`Specified --node-exe does not exist: ${candidate}`);
    }
    return candidate;
  }
  const env = buildPcAppNodeExeEnv(process.env);
  if (opts.version) env.IMCODES_BUILD_VERSION = opts.version;
  execFileSync(process.execPath, [join(REPO_ROOT, 'scripts', 'build-node-exe.mjs')], {
    cwd: REPO_ROOT,
    env,
    stdio: 'inherit',
  });
  if (!existsSync(candidate)) {
    throw new Error(`build-node-exe.mjs did not produce expected binary at ${candidate}`);
  }
  return candidate;
}

async function ensureBuiltBundledTmux(opts) {
  const targetDir = opts.tmuxDir || DEFAULT_TMUX_DIR;
  if (opts.tmuxDir) {
    verifyBundledTmux(targetDir);
    return targetDir;
  }
  if (existsSync(join(targetDir, 'bin', 'tmux'))) {
    verifyBundledTmux(targetDir);
    return targetDir;
  }
  await buildMacosBundledTmux({ outDir: targetDir });
  return targetDir;
}

function isMachOBinaryHeader(filePath) {
  let fd;
  try {
    fd = openSync(filePath, 'r');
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
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function filesAreByteIdentical(aPath, bPath) {
  const aStat = statSync(aPath);
  const bStat = statSync(bPath);
  if (aStat.size !== bStat.size) return false;
  return Buffer.compare(readFileSync(aPath), readFileSync(bPath)) === 0;
}

function collectDaemonRuntimeMachOFiles(searchDir, runtimeRoot) {
  if (!existsSync(searchDir)) return [];
  const cuHelperRoot = `${join(runtimeRoot, 'package', 'dist', 'computer-use-helper')}/`;
  const results = [];
  const stack = [searchDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const name of readdirSync(cur).sort()) {
      const fullPath = join(cur, name);
      if (fullPath.startsWith(cuHelperRoot)) continue;
      const lst = lstatSync(fullPath);
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        stack.push(fullPath);
      } else if (lst.isFile() && isMachOBinaryHeader(fullPath)) {
        results.push(fullPath);
      }
    }
  }
  return results.sort();
}

function signMergedMacosMachO(
  filePath,
  { entitlementsPath, requireSign = false, execFn = execFileSync, env = process.env } = {},
) {
  const identity = env.IMCODES_MACOS_SIGNING_IDENTITY?.trim() ?? '';
  if (identity && !/^[a-f0-9]{40}$/i.test(identity)) {
    throw new Error('IMCODES_MACOS_SIGNING_IDENTITY must be a 40-character SHA-1 hex fingerprint');
  }
  if (!identity) {
    if (requireSign) {
      throw new Error(
        `Developer ID signing identity (IMCODES_MACOS_SIGNING_IDENTITY) is required to sign ${filePath} (--require-sign)`,
      );
    }
    execFn('codesign', ['--force', '--sign', '-', filePath], { stdio: 'pipe' });
    return;
  }
  const args = appendCodesignKeychainArgs([
    '--force',
    '--timestamp',
    '--options',
    'runtime',
    ...(entitlementsPath ? ['--entitlements', entitlementsPath] : []),
    '--sign',
    identity,
    filePath,
  ], env.IMCODES_MACOS_KEYCHAIN_PATH);
  if (execFn === execFileSync) {
    runCodesignWithTimestampRetry('codesign', args, {}, { keychainPath: env.IMCODES_MACOS_KEYCHAIN_PATH ?? '' });
  } else {
    execFn('codesign', args, { stdio: 'pipe' });
  }
}

function readMachOArchs(filePath, execFn = execFileSync) {
  const raw = String(execFn('lipo', ['-archs', filePath], { encoding: 'utf8', stdio: 'pipe' }) ?? '').trim();
  if (!raw) {
    throw new Error(`lipo -archs returned empty architectures for ${filePath}`);
  }
  return raw.split(/\s+/u).filter(Boolean);
}

const UNIVERSAL_MACOS_REQUIRED_ARCHS = Object.freeze(['arm64', 'x86_64']);

/**
 * Enforce that bundled macOS universal runtime executables (`bin/node` and, when
 * present, `bin/opencode`) are genuine Mach-O binaries carrying both `arm64` and `x86_64` slices.
 */
export function assertUniversalMacosDaemonRuntimeBinaries(runtimeDir, { execFn = execFileSync } = {}) {
  const absDir = resolve(runtimeDir);
  const targets = [
    { relPath: 'bin/node', required: true },
    { relPath: 'bin/opencode', required: false },
  ];
  const verified = {};
  for (const target of targets) {
    const binPath = join(absDir, ...target.relPath.split('/'));
    if (!existsSync(binPath)) {
      if (target.required) {
        throw new Error(`Bundled macOS universal binary missing at ${binPath}`);
      }
      continue;
    }
    const info = inspectRegularFile(binPath);
    if (!info.isFile || info.size === 0) {
      throw new Error(`Bundled macOS universal binary is invalid or empty at ${binPath}`);
    }
    if (!isMachOBinaryHeader(binPath)) {
      throw new Error(`Bundled macOS universal binary ${target.relPath} is not a Mach-O executable at ${binPath}`);
    }
    const archs = readMachOArchs(binPath, execFn);
    const missing = UNIVERSAL_MACOS_REQUIRED_ARCHS.filter((arch) => !archs.includes(arch));
    if (missing.length > 0) {
      throw new Error(
        `Bundled macOS universal binary ${target.relPath} is missing required architecture(s) [${missing.join(', ')}]; found [${archs.join(', ')}]`,
      );
    }
    verified[target.relPath] = archs;
  }
  return verified;
}

function mergeMachOBinaryWithLipo(dstChild, srcChild, { execFn = execFileSync } = {}) {
  const dstArchs = readMachOArchs(dstChild, execFn);
  const srcArchs = readMachOArchs(srcChild, execFn);
  const dstSet = new Set(dstArchs);
  const missingArchs = [...new Set(srcArchs.filter((arch) => !dstSet.has(arch)))];
  if (missingArchs.length === 0) {
    return false;
  }

  const hasOverlap = srcArchs.some((arch) => dstSet.has(arch));
  const tmpFat = `${dstChild}.universal.tmp`;
  const sliceTmps = [];
  try {
    let inputs;
    if (!hasOverlap) {
      inputs = [dstChild, srcChild];
    } else {
      for (const arch of missingArchs) {
        const sliceTmp = `${dstChild}.${arch}.slice.tmp`;
        sliceTmps.push(sliceTmp);
        execFn('lipo', ['-thin', arch, srcChild, '-output', sliceTmp], { stdio: 'pipe' });
      }
      inputs = [dstChild, ...sliceTmps];
    }
    execFn('lipo', ['-create', ...inputs, '-output', tmpFat], { stdio: 'pipe' });
    renameSync(tmpFat, dstChild);
    return true;
  } finally {
    rmSync(tmpFat, { force: true });
    for (const sliceTmp of sliceTmps) {
      rmSync(sliceTmp, { force: true });
    }
  }
}

/**
 * Merge `darwin-arm64` and `darwin-x64` staged `daemon-runtime` directories into a single
 * relocatable directory tree suitable for a macOS Universal `.app` bundle.
 */
export function mergeUniversalMacosDaemonRuntime({
  arm64Dir,
  x64Dir,
  outDir,
  requireSign = false,
  execFn = execFileSync,
  env = process.env,
}) {
  const absArm64 = resolve(arm64Dir);
  const absX64 = resolve(x64Dir);
  const absOut = resolve(outDir);
  const arm64Opencode = join(absArm64, 'bin', 'opencode');
  const x64Opencode = join(absX64, 'bin', 'opencode');
  if (existsSync(arm64Opencode) !== existsSync(x64Opencode)) {
    throw new Error(
      `daemon-runtime universal merge opencode mismatch: arm64=${existsSync(arm64Opencode)}, x64=${existsSync(x64Opencode)}`,
    );
  }
  rmSync(absOut, { recursive: true, force: true });
  cpSync(absArm64, absOut, { recursive: true, dereference: false });
  rmSync(join(absOut, 'daemon-runtime.files.json'), { force: true });
  rmSync(join(absOut, 'package', 'node_modules', 'node-pty', 'build'), { recursive: true, force: true });

  const entitlementsPath = join(REPO_ROOT, 'native', 'macos-node', 'daemon-runtime.entitlements');
  const walk = (srcDir, relPrefix) => {
    for (const name of readdirSync(srcDir)) {
      const srcChild = join(srcDir, name);
      const lst = lstatSync(srcChild);
      if (lst.isSymbolicLink()) {
        throw new Error(`daemon-runtime merge refuses symbolic link: ${relPrefix ? `${relPrefix}/${name}` : name}`);
      }
      const relPosix = relPrefix ? `${relPrefix}/${name}` : name;
      if (relPosix === 'daemon-runtime.files.json' || relPosix === 'package/node_modules/node-pty/build') {
        continue;
      }
      const dstChild = join(absOut, ...relPosix.split('/'));
      if (lst.isDirectory()) {
        mkdirSync(dstChild, { recursive: true });
        walk(srcChild, relPosix);
        continue;
      }
      if (!lst.isFile()) continue;
      if (!existsSync(dstChild)) {
        mkdirSync(dirname(dstChild), { recursive: true });
        copyFileSync(srcChild, dstChild);
        chmodSync(dstChild, (lst.mode & 0o111) !== 0 ? 0o755 : 0o644);
        continue;
      }
      if (filesAreByteIdentical(dstChild, srcChild)) continue;
      if (isMachOBinaryHeader(dstChild) && isMachOBinaryHeader(srcChild)) {
        if (mergeMachOBinaryWithLipo(dstChild, srcChild, { execFn })) {
          chmodSync(dstChild, (lst.mode & 0o111) !== 0 ? 0o755 : 0o644);
        }
      }
    }
  };
  walk(absX64, '');

  // Enforce universal arm64 + x86_64 slices before signing so identical/single-arch inputs cannot slip through.
  assertUniversalMacosDaemonRuntimeBinaries(absOut, { execFn });

  // Sign every embedded Mach-O inside-out (package addons/dylibs/spawn-helper first, bin/opencode and bin/node last with entitlements).
  for (const machOFile of collectDaemonRuntimeMachOFiles(join(absOut, 'package'), absOut)) {
    signMergedMacosMachO(machOFile, { requireSign, execFn, env });
  }
  const mergedOpencodePath = join(absOut, 'bin', 'opencode');
  if (existsSync(mergedOpencodePath) && isMachOBinaryHeader(mergedOpencodePath)) {
    signMergedMacosMachO(mergedOpencodePath, {
      entitlementsPath,
      requireSign,
      execFn,
      env,
    });
  }
  const mergedNodePath = join(absOut, 'bin', 'node');
  if (existsSync(mergedNodePath) && isMachOBinaryHeader(mergedNodePath)) {
    signMergedMacosMachO(mergedNodePath, {
      entitlementsPath,
      requireSign,
      execFn,
      env,
    });
  }

  validateDaemonRuntimeLayout(absOut, 'darwin');
  return absOut;
}

function buildSingleDaemonRuntimeStage(target, stageDir, opts, { skipBuild = false, env = process.env } = {}) {
  const args = [
    join(REPO_ROOT, 'scripts', 'build-daemon-runtime.mjs'),
    '--target',
    target,
    '--stage-dir',
    stageDir,
    '--keep-staging',
  ];
  if (opts.version) {
    args.push('--build-version', opts.version);
  }
  if (skipBuild || opts.skipBuild) {
    args.push('--skip-build');
  }
  execFileSync(process.execPath, args, {
    cwd: REPO_ROOT,
    env,
    stdio: 'inherit',
  });
}

function ensureBuiltDaemonRuntime(opts, deps = {}) {
  const env = deps.env ?? process.env;
  const execFn = deps.execFn ?? execFileSync;
  if (opts.daemonRuntimeDir) {
    if (opts.platform === 'darwin' && opts.arch === 'universal' && opts.daemonRuntimeX64Dir) {
      const mergedDir = join(DEFAULT_NODE_EXE_DIR, 'pc-app-daemon-runtime-universal');
      return mergeUniversalMacosDaemonRuntime({
        arm64Dir: opts.daemonRuntimeDir,
        x64Dir: opts.daemonRuntimeX64Dir,
        outDir: mergedDir,
        requireSign: Boolean(opts.requireSign),
        execFn,
        env,
      });
    }
    validateDaemonRuntimeLayout(opts.daemonRuntimeDir, opts.platform);
    if (opts.platform === 'darwin' && opts.arch === 'universal') {
      assertUniversalMacosDaemonRuntimeBinaries(opts.daemonRuntimeDir, { execFn });
    }
    return opts.daemonRuntimeDir;
  }

  if (opts.platform === 'darwin' && opts.arch === 'universal') {
    const arm64Dir = join(DEFAULT_NODE_EXE_DIR, 'pc-app-daemon-runtime-arm64');
    const x64Dir = join(DEFAULT_NODE_EXE_DIR, 'pc-app-daemon-runtime-x64');
    const mergedDir = join(DEFAULT_NODE_EXE_DIR, 'pc-app-daemon-runtime-universal');
    buildSingleDaemonRuntimeStage('darwin-arm64', arm64Dir, opts, { skipBuild: Boolean(opts.skipBuild), env });
    buildSingleDaemonRuntimeStage('darwin-x64', x64Dir, opts, { skipBuild: true, env });
    return mergeUniversalMacosDaemonRuntime({
      arm64Dir,
      x64Dir,
      outDir: mergedDir,
      requireSign: Boolean(opts.requireSign),
      execFn,
      env,
    });
  }

  const target = `${opts.platform}-${opts.arch}`;
  const stageDir = join(DEFAULT_NODE_EXE_DIR, `pc-app-daemon-runtime-${target}`);
  buildSingleDaemonRuntimeStage(target, stageDir, opts, { skipBuild: Boolean(opts.skipBuild), env });
  validateDaemonRuntimeLayout(stageDir, opts.platform);
  return stageDir;
}

function quoteShellSingleArg(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * Temporarily prepend a `codesign` wrapper to `PATH` while `electronBuilderBuildFn`
 * executes on `darwin`, so `@electron/osx-sign` retries transient Apple TSA errors.
 * Non-`darwin` builds run directly without touching `PATH` or creating temp files.
 */
export async function withMacosCodesignRetryShim(platform, fn, deps = {}) {
  if (platform !== 'darwin') {
    return await fn();
  }
  const env = deps.env ?? process.env;
  const makeTempDir = deps.mkdtempSync ?? mkdtempSync;
  const shimRootDir = makeTempDir(join(tmpdir(), 'imcodes-codesign-shim-'));
  const binDir = join(shimRootDir, 'bin');
  const shimBinPath = join(binDir, 'codesign');
  const nodeExecPath = deps.nodeExecPath ?? process.execPath;
  const shimScriptPath = deps.shimScriptPath ?? MACOS_CODESIGN_RETRY_SHIM_SCRIPT;
  const hadPath = Object.prototype.hasOwnProperty.call(env, 'PATH');
  const prevPath = env.PATH;
  const fallbackBasePath =
    typeof prevPath === 'string' && prevPath.length > 0
      ? prevPath
      : (deps.defaultPath ?? DEFAULT_DARWIN_SYSTEM_PATH);

  try {
    mkdirSync(binDir, { recursive: true });
    const wrapper = [
      '#!/bin/sh',
      '# IMCODES_CODESIGN_RETRY_SHIM_WRAPPER',
      `export IMCODES_CODESIGN_SHIM_DIR=${quoteShellSingleArg(binDir)}`,
      `exec ${quoteShellSingleArg(nodeExecPath)} ${quoteShellSingleArg(shimScriptPath)} "$@"`,
      '',
    ].join('\n');
    writeFileSync(shimBinPath, wrapper, { mode: 0o755 });
    chmodSync(shimBinPath, 0o755);
    env.PATH = `${binDir}${delimiter}${fallbackBasePath}`;
    return await fn({ shimDir: binDir, shimPath: shimBinPath });
  } finally {
    if (hadPath) {
      env.PATH = prevPath;
    } else {
      delete env.PATH;
    }
    rmSync(shimRootDir, { recursive: true, force: true });
  }
}

export async function runBuildPcApp(opts, deps = {}) {
  const hostPlatform = deps.platform ?? process.platform;
  const ensureNodeExeFn = deps.ensureBuiltNodeExeFn ?? ensureBuiltNodeExe;
  const ensureDaemonRuntimeFn = deps.ensureBuiltDaemonRuntimeFn ?? ((buildOpts) => ensureBuiltDaemonRuntime(buildOpts, deps));
  const ensureTmuxFn = deps.ensureBuiltBundledTmuxFn ?? ensureBuiltBundledTmux;
  const buildSpeechFn = deps.buildMacosSpeechHelperFn ?? buildMacosSpeechHelper;
  const buildVisionOcrFn = deps.buildMacosVisionOcrHelperFn ?? buildMacosVisionOcrHelper;
  const buildSpeechMlxFn = deps.buildMacosSpeechMlxHelperFn ?? buildMacosSpeechMlxHelper;
  const buildWinSpeechFn = deps.buildWindowsSpeechHelperFn ?? buildWindowsSpeechHelper;
  const buildLinuxSpeechFn = deps.buildLinuxSpeechHelperFn ?? buildLinuxSpeechHelper;
  const stageResourcesFn = deps.stagePcAppResourcesFn ?? stagePcAppResources;
  const verifyMacAppFn = deps.verifyPackagedMacosAppFn ?? verifyPackagedMacosApp;
  const verifyWinDirFn = deps.verifyPackagedWindowsDirFn ?? verifyPackagedWindowsDir;
  const verifyLinuxDirFn = deps.verifyPackagedLinuxDirFn ?? verifyPackagedLinuxDir;
  const execTscFn = deps.execFn ?? execFileSync;

  const isExplicitAppVerify = Boolean(opts.verifyOnly && opts.appPath);
  const isX64Exempt = isExplicitAppVerify
    ? opts.arch === 'x64' && opts.archExplicit === true
    : opts.arch === 'x64';
  const requireMlxForBuild = Boolean(opts.requireMlx) && !isX64Exempt;

  if (opts.verifyOnly) {
    if (opts.platform === 'darwin') {
      const appPath = opts.appPath || resolveElectronBuilderMacAppPath(opts.outDir, opts.arch);
      return verifyMacAppFn(appPath, {
        requireNotarized: opts.requireNotarize,
        requireMlx: requireMlxForBuild,
        requireLocalAutomation: Boolean(opts.requireLocalAutomation),
        requireUniversalLocalAutomation: opts.arch === 'universal',
        requireDaemonRuntime: Boolean(opts.requireDaemonRuntime),
        requireUniversalDaemonRuntime: opts.arch === 'universal',
      });
    }
    if (opts.platform === 'linux') {
      const linuxDir = opts.linuxDir || join(opts.outDir, 'linux-unpacked');
      return verifyLinuxDirFn(linuxDir, {
        requireDaemonRuntime: Boolean(opts.requireDaemonRuntime),
        ...(deps.execFn ? { execFn: deps.execFn } : {}),
        ...(deps.env ? { env: deps.env } : {}),
      });
    }
    const winDir = opts.winDir || join(opts.outDir, 'win-unpacked');
    return verifyWinDirFn(winDir, {
      installerExePath: opts.installerExe || undefined,
      expectedSignerSha256: process.env.IMCODES_WINDOWS_SIGNING_CERT_SHA256?.trim() ?? '',
      requireWinAsr: Boolean(opts.requireWinAsr),
      requireEdgeNode: Boolean(opts.requireEdgeNode),
      requireLocalAutomation: Boolean(opts.requireLocalAutomation),
      requireDaemonRuntime: Boolean(opts.requireDaemonRuntime),
      requireSign: Boolean(opts.requireSign),
      platform: hostPlatform,
      ...(deps.execFn ? { execFn: deps.execFn } : {}),
      ...(deps.env ? { env: deps.env } : {}),
    });
  }

  if (hostPlatform !== opts.platform) {
    throw new Error(`Building ${opts.platform} PC App must run on matching host OS (current: ${hostPlatform})`);
  }

  if (!opts.skipBuild) {
    const writeBuildConfigFn = deps.writeBuildConfigFn ?? writePcAppBuildConfig;
    writeBuildConfigFn({ env: process.env });
    const tscBin = join(PC_APP_DIR, 'node_modules', '.bin', hostPlatform === 'win32' ? 'tsc.cmd' : 'tsc');
    execTscFn(tscBin, ['-p', join(PC_APP_DIR, 'tsconfig.json')], {
      cwd: PC_APP_DIR,
      stdio: 'inherit',
      ...(hostPlatform === 'win32' ? { shell: true } : {}),
    });
    const injectPreloadFn = deps.injectPreloadGlobalVoiceChannelsFn ?? injectPreloadGlobalVoiceChannels;
    injectPreloadFn({
      preloadJsPath: join(PC_APP_DIR, 'dist', 'src', 'preload.cjs'),
      jsonPath: join(PC_APP_DIR, 'dist', 'src', 'shared-pc-voice-global.json'),
    });
    const injectLocalAutoFn = deps.injectPreloadLocalAutomationChannelsFn ?? injectPreloadLocalAutomationChannels;
    injectLocalAutoFn({
      preloadJsPath: join(PC_APP_DIR, 'dist', 'src', 'preload.cjs'),
      jsonPath: join(PC_APP_DIR, 'dist', 'src', 'shared-local-automation.json'),
    });
    const injectScreenCapFn = deps.injectPreloadScreenCaptureChannelsFn ?? injectPreloadScreenCaptureChannels;
    injectScreenCapFn({
      preloadJsPath: join(PC_APP_DIR, 'dist', 'src', 'preload.cjs'),
      jsonPath: join(PC_APP_DIR, 'dist', 'src', 'shared-pc-screen-capture.json'),
    });
  }

  const nodeExePath = ensureNodeExeFn(opts);
  const daemonRuntimeDir = ensureDaemonRuntimeFn(opts);
  const tmuxDir = opts.platform === 'darwin' ? await ensureTmuxFn(opts) : '';
  const speechBinPath = opts.platform === 'darwin'
    ? buildSpeechFn({ arch: opts.arch })
    : undefined;
  const visionOcrBinPath = opts.platform === 'darwin'
    ? (opts.visionOcrBin || (buildVisionOcrFn ? buildVisionOcrFn({ arch: opts.arch }) : undefined))
    : undefined;
  const mlxSpeech = opts.platform === 'darwin'
    ? buildSpeechMlxFn({ arch: opts.arch, requireMlx: requireMlxForBuild })
    : null;
  const winSpeech = opts.platform === 'win32'
    ? buildWinSpeechFn({ arch: opts.arch, requireWinAsr: Boolean(opts.requireWinAsr) })
    : null;
  const linuxSpeech = opts.platform === 'linux'
    ? buildLinuxSpeechFn({ arch: opts.arch, requireLinuxAsr: Boolean(opts.requireLinuxAsr) })
    : null;

  const staged = stageResourcesFn({
    platform: opts.platform,
    nodeExePath,
    ...(daemonRuntimeDir ? { daemonRuntimeDir } : {}),
    requireDaemonRuntime: Boolean(opts.requireDaemonRuntime),
    ...(opts.platform === 'win32' && opts.edgeNodeExe ? { edgeNodeExePath: opts.edgeNodeExe } : {}),
    ...(opts.platform === 'win32' && opts.requireEdgeNode ? { requireEdgeNode: true } : {}),
    tmuxDir,
    speechBinPath,
    mlxSpeechBinPath: mlxSpeech?.binPath,
    mlxMetallibPath: mlxSpeech?.metallibPath ?? undefined,
    winSpeechBinPath: winSpeech?.binPath,
    winSpeechRuntimeDlls: winSpeech?.runtimeDlls,
    requireWinAsr: opts.platform === 'win32' ? Boolean(opts.requireWinAsr) : false,
    linuxSpeechBinPath: linuxSpeech?.binPath,
    linuxSpeechRuntimeLibs: linuxSpeech?.runtimeLibs,
    ...(opts.localAutomationBin ? { localAutomationBinPath: opts.localAutomationBin } : {}),
    requireLocalAutomation: Boolean(opts.requireLocalAutomation),
    ...(visionOcrBinPath ? { visionOcrBinPath } : {}),
    requireLinuxAsr: opts.platform === 'linux' ? Boolean(opts.requireLinuxAsr) : false,
    stageDir: opts.stageDir,
    hostPlatform: deps.hostPlatform ?? hostPlatform,
    ...(deps.execFn ? { execFn: deps.execFn } : {}),
    ...(deps.env ? { env: deps.env } : {}),
  });

  const childEnv = buildPcAppNodeExeEnv(process.env);
  childEnv.IMCODES_PC_APP_TARGET_PLATFORM = opts.platform;
  if (opts.platform === 'darwin') childEnv.IMCODES_PC_APP_MAC_STAGE_DIR = staged.stageDir;
  if (opts.requireSign) childEnv.IMCODES_PC_APP_REQUIRE_SIGNING = '1';
  if (opts.requireNotarize) childEnv.IMCODES_PC_APP_REQUIRE_NOTARIZE = '1';

  // Propagate strict signing/notary enforcement to hooks running in-process.
  process.env.IMCODES_PC_APP_TARGET_PLATFORM = opts.platform;
  if (opts.platform === 'darwin') process.env.IMCODES_PC_APP_MAC_STAGE_DIR = staged.stageDir;
  if (opts.requireSign) process.env.IMCODES_PC_APP_REQUIRE_SIGNING = '1';
  if (opts.requireNotarize) process.env.IMCODES_PC_APP_REQUIRE_NOTARIZE = '1';
  delete process.env.IMCODES_REQUIRE_COMPUTER_USE_HELPER;

  if (opts.platform === 'win32' && staged.daemonRuntimeDir) {
    ensureWindowsStagedDaemonRuntimeSigned({
      daemonRuntimeDir: staged.daemonRuntimeDir,
      requireSign: Boolean(opts.requireSign),
      execFn: execTscFn,
      env: deps.env ?? childEnv,
    });
  }
  if (opts.platform === 'win32' && staged.localAutomationBinPath) {
    ensureWindowsStagedFileSigned({
      filePath: staged.localAutomationBinPath,
      requireSign: Boolean(opts.requireSign),
      execFn: execTscFn,
      env: deps.env ?? childEnv,
      purpose: 'Windows imcodes-local-automation.exe',
    });
  }

  const config = createPcAppElectronBuilderConfig({
    platform: opts.platform,
    macArch: opts.platform === 'darwin' ? opts.arch : 'arm64',
    winArch: opts.platform === 'win32' ? opts.arch : 'x64',
    linuxArch: opts.platform === 'linux' ? opts.arch : 'x64',
    outDir: opts.outDir,
    macStageDir: opts.platform === 'darwin' ? staged.stageDir : join(DEFAULT_STAGE_ROOT, 'darwin'),
    winStageDir: opts.platform === 'win32' ? staged.stageDir : join(DEFAULT_STAGE_ROOT, 'win32'),
    linuxStageDir: opts.platform === 'linux' ? staged.stageDir : join(DEFAULT_STAGE_ROOT, 'linux'),
    includeMlxSpeech: opts.platform === 'darwin' ? Boolean(staged.mlxSpeechBinPath) : false,
    includeLocalAutomation: opts.platform === 'darwin' ? Boolean(staged.localAutomationBinPath) : false,
    includeVisionOcr: opts.platform === 'darwin' ? Boolean(staged.visionOcrBinPath) : false,
    includeDaemonRuntime: Boolean(staged.daemonRuntimeDir),
    version: opts.version || undefined,
    env: childEnv,
  });

  const electronBuilderBuildFn = deps.electronBuilderBuildFn ?? (async (buildOpts) => {
    const require = createRequire(join(PC_APP_DIR, 'package.json'));
    const electronBuilder = require('electron-builder');
    const targets = opts.platform === 'darwin'
      ? electronBuilder.Platform.MAC.createTarget(['dmg', 'zip'], electronBuilder.archFromString(opts.arch))
      : opts.platform === 'linux'
        ? electronBuilder.Platform.LINUX.createTarget(['AppImage'], electronBuilder.archFromString(opts.arch))
        : electronBuilder.Platform.WINDOWS.createTarget(['nsis'], electronBuilder.archFromString(opts.arch));
    return electronBuilder.build({
      targets,
      ...buildOpts,
    });
  });

  const artifactPaths = await withMacosCodesignRetryShim(opts.platform, () =>
    electronBuilderBuildFn({
      projectDir: PC_APP_DIR,
      config,
      publish: 'never',
    }),
  );

  if (opts.platform === 'darwin') {
    const appPath = opts.appPath || resolveElectronBuilderMacAppPath(opts.outDir, opts.arch);
    if (existsSync(join(appPath, 'Contents', 'Info.plist')) || deps.execFn) {
      resealMacosAppSpeechHelper(appPath, { env: childEnv, execFn: execTscFn });
    }
    const verification = verifyMacAppFn(appPath, {
      requireNotarized: opts.requireNotarize,
      requireMlx: requireMlxForBuild,
      requireLocalAutomation: Boolean(opts.requireLocalAutomation || staged.localAutomationBinPath),
      requireUniversalLocalAutomation: opts.arch === 'universal',
      requireDaemonRuntime: Boolean(opts.requireDaemonRuntime || staged.daemonRuntimeDir),
      requireUniversalDaemonRuntime: opts.arch === 'universal',
    });
    const buildPkgFn = deps.buildMacosPkgFn ?? buildMacosPcAppPkg;
    const isRealDarwinHost = process.platform === 'darwin';
    const shouldBuildPkg = Boolean(deps.buildMacosPkgFn)
      || (isRealDarwinHost && (existsSync(appPath) || Boolean(opts.requireEdgeNode)));
    const pkgResult = shouldBuildPkg
      ? buildPkgFn({
        appPath,
        version: opts.version || verification?.version || undefined,
        arch: opts.arch,
        outDir: opts.outDir,
        edgeNodeExe: opts.edgeNodeExe || '',
        edgeNodeApp: opts.edgeNodeApp || '',
        allowBareEdgeFallback: Boolean(opts.allowBareEdgeNode),
        requireEdgeNode: Boolean(opts.requireEdgeNode),
        requireSign: Boolean(opts.requireSign),
        requireNotarize: Boolean(opts.requireNotarize),
        hostPlatform,
        env: deps.env ?? childEnv,
        ...(deps.execFn ? { execFn: deps.execFn } : {}),
      })
      : null;
    const finalArtifacts = pkgResult?.pkgPath
      ? [...artifactPaths, pkgResult.pkgPath]
      : artifactPaths;
    return {
      platform: 'darwin',
      arch: opts.arch,
      artifactPaths: finalArtifacts,
      verification,
      ...(pkgResult ? { pkg: pkgResult } : {}),
    };
  }

  if (opts.platform === 'linux') {
    const linuxUnpackedDir = opts.linuxDir || join(opts.outDir, 'linux-unpacked');
    const verification = verifyLinuxDirFn(linuxUnpackedDir, {
      requireDaemonRuntime: Boolean(opts.requireDaemonRuntime || staged.daemonRuntimeDir),
      ...(deps.execFn ? { execFn: deps.execFn } : {}),
      env: deps.env ?? childEnv,
    });
    return {
      platform: 'linux',
      arch: opts.arch,
      artifactPaths,
      verification,
    };
  }

  const winUnpackedDir = join(opts.outDir, 'win-unpacked');
  const installerExePath = artifactPaths.find((p) => p.endsWith('.exe'))
    ?? readdirSync(opts.outDir).filter((f) => f.endsWith('.exe')).map((f) => join(opts.outDir, f))[0];
  const verification = verifyWinDirFn(winUnpackedDir, {
    installerExePath,
    expectedSignerSha256: childEnv.IMCODES_WINDOWS_SIGNING_CERT_SHA256?.trim() ?? '',
    requireWinAsr: Boolean(opts.requireWinAsr),
    requireEdgeNode: Boolean(opts.requireEdgeNode),
    requireLocalAutomation: Boolean(opts.requireLocalAutomation || staged.localAutomationBinPath),
    requireDaemonRuntime: Boolean(opts.requireDaemonRuntime || staged.daemonRuntimeDir),
    requireSign: Boolean(opts.requireSign),
    platform: hostPlatform,
    ...(deps.execFn ? { execFn: deps.execFn } : {}),
    env: deps.env ?? childEnv,
  });
  return {
    platform: 'win32',
    arch: opts.arch,
    artifactPaths,
    verification,
  };
}

export function ensureDevMacosVisionOcrHelper({
  srcPath = DEFAULT_VISION_OCR_SWIFT_SRC,
  outPath = join(DEFAULT_SPEECH_BIN_DIR, 'imcodes-vision-ocr'),
  arch = process.arch === 'x64' ? 'x64' : 'arm64',
  platform = process.platform,
  execFn = execFileSync,
} = {}) {
  if (platform !== 'darwin') return null;
  if (!existsSync(srcPath)) return null;
  if (existsSync(outPath)) {
    try {
      if (statSync(outPath).mtimeMs >= statSync(srcPath).mtimeMs) {
        return outPath;
      }
    } catch {
      // Rebuild below.
    }
  }
  return buildMacosVisionOcrHelper({ srcPath, outPath, arch, execFn });
}

async function main() {
  if (process.argv.includes('--ensure-vision-ocr-dev')) {
    const out = ensureDevMacosVisionOcrHelper();
    process.stdout.write(`${JSON.stringify({ ok: true, visionOcrBin: out })}\n`);
    return;
  }
  const opts = parseBuildPcAppArgs();
  if (opts.fetchEdge) {
    const fetched = await fetchVerifiedEdgeArtifactsForPcApp({
      channel: opts.channel,
      platform: opts.platform,
      outDir: opts.outDir,
      ...(opts.r2BaseUrl ? { baseUrl: opts.r2BaseUrl } : {}),
      ...(opts.r2Prefix ? { r2Prefix: opts.r2Prefix } : {}),
      ...(opts.manifestFile ? { manifestFile: opts.manifestFile } : {}),
      allowBareEdgeFallback: Boolean(opts.allowBareEdgeNode),
    });
    process.stdout.write(`${JSON.stringify(fetched, null, 2)}\n`);
    return;
  }
  if (opts.fetchDaemonRuntime) {
    const fetched = await fetchVerifiedDaemonRuntimeFromR2({
      channel: opts.channel,
      platform: opts.platform,
      outDir: opts.outDir,
      ...(opts.r2BaseUrl ? { baseUrl: opts.r2BaseUrl } : {}),
      ...(opts.r2Prefix ? { r2Prefix: opts.r2Prefix } : {}),
      ...(opts.manifestFile ? { manifestFile: opts.manifestFile } : {}),
    });
    process.stdout.write(`${JSON.stringify(fetched, null, 2)}\n`);
    return;
  }
  const report = await runBuildPcApp(opts);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
