import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { AZURE_ARTIFACT_SIGNING_PUBLISHER_NAMES, resolveWindowsSigningConfig } from './scripts/win-sign.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const PC_APP_DIR = THIS_DIR;
export const REPO_ROOT = resolve(THIS_DIR, '..', '..');

export const PC_APP_BUNDLE_ID = 'codes.im.pc';
export const PC_APP_PRODUCT_NAME = 'IM.codes';
export const DEFAULT_PC_APP_UPDATE_URL = 'https://dl.im.codes/pc-app';
export const PC_APP_AFTER_PACK_HOOK = resolve(PC_APP_DIR, 'scripts', 'after-pack.mjs');
export const PC_APP_AFTER_SIGN_HOOK = resolve(PC_APP_DIR, 'scripts', 'after-sign.mjs');
export const PC_APP_WIN_SIGN_HOOK = resolve(PC_APP_DIR, 'scripts', 'win-sign.mjs');
export const PC_APP_MAC_ENTITLEMENTS = resolve(PC_APP_DIR, 'build', 'entitlements.mac.plist');
export const PC_APP_MAC_ENTITLEMENTS_INHERIT = resolve(PC_APP_DIR, 'build', 'entitlements.mac.inherit.plist');
export const PC_APP_MAC_LPROJ_DIR = resolve(PC_APP_DIR, 'build', 'lproj');
export const PC_APP_WIN_INSTALLER_NSH = resolve(PC_APP_DIR, 'build', 'installer.nsh');
export const PC_APP_MAC_ICON = resolve(PC_APP_DIR, 'build', 'icon.icns');
export const PC_APP_WIN_ICON = resolve(PC_APP_DIR, 'build', 'icon.ico');
export const PC_APP_PNG_ICON = resolve(PC_APP_DIR, 'build', 'icon.png');
export const PC_APP_MAC_NESTED_BINARIES = Object.freeze([
  'Contents/Resources/bin/tmux',
  'Contents/Resources/imcodes',
  'Contents/Resources/imcodes-speech',
]);
export const PC_APP_MAC_MLX_BINARY = 'Contents/Resources/imcodes-speech-mlx';
export const PC_APP_MAC_LOCAL_AUTOMATION_BINARY = 'Contents/Resources/imcodes-local-automation';
export const PC_APP_MAC_VISION_OCR_BINARY = 'Contents/Resources/imcodes-vision-ocr';
export const PC_APP_MAC_DAEMON_RUNTIME_NODE = 'Contents/Resources/daemon-runtime/bin/node';
export const PC_APP_MAC_DAEMON_RUNTIME_OPENCODE = 'Contents/Resources/daemon-runtime/bin/opencode';
export const PC_APP_MAC_DAEMON_RUNTIME_GLOB = 'Contents/Resources/daemon-runtime/**';

/**
 * Resolve macOS code-signing options for electron-builder.
 * - Release CI sets `IMCODES_MACOS_SIGNING_IDENTITY` (40-hex SHA-1) or `CSC_NAME`/`CSC_LINK`,
 *   enabling Developer ID signing with Hardened Runtime.
 * - Local unsigned/dev builds fall back to ad-hoc signing (`identity: "-"`,
 *   `hardenedRuntime: false`) so nested binaries and the `.app` still execute and pass
 *   `codesign --verify --deep --strict` (Gate ③) without a keychain identity.
 */
export function resolveMacosSigningOptions(env = process.env) {
  const sha1Identity = env.IMCODES_MACOS_SIGNING_IDENTITY?.trim() ?? '';
  if (sha1Identity) {
    if (!/^[a-f0-9]{40}$/i.test(sha1Identity)) {
      throw new Error('IMCODES_MACOS_SIGNING_IDENTITY must be a 40-character SHA-1 hex fingerprint');
    }
    return {
      identity: sha1Identity,
      hardenedRuntime: true,
      mode: 'release',
    };
  }
  const cscName = env.CSC_NAME?.trim() ?? '';
  const cscLink = env.CSC_LINK?.trim() ?? '';
  if (cscName || cscLink) {
    return {
      identity: cscName || undefined,
      hardenedRuntime: true,
      mode: 'release',
    };
  }
  if (env.IMCODES_PC_APP_REQUIRE_SIGNING === '1') {
    throw new Error(
      'IMCODES_PC_APP_REQUIRE_SIGNING=1 requires IMCODES_MACOS_SIGNING_IDENTITY, CSC_NAME, or CSC_LINK',
    );
  }
  return {
    identity: '-',
    hardenedRuntime: false,
    mode: 'ad-hoc',
  };
}

/**
 * Resolve the HTTPS-only generic auto-update feed URL for `electron-builder` / `electron-updater`.
 * Defaults to `DEFAULT_PC_APP_UPDATE_URL` (`https://dl.im.codes/pc-app`). Rejects non-HTTPS or
 * credential-bearing overrides fail-closed.
 */
export function resolvePcAppUpdateUrl(env = process.env) {
  const raw = env.IMCODES_PC_APP_UPDATE_URL?.trim() ?? '';
  if (!raw) return DEFAULT_PC_APP_UPDATE_URL;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('IMCODES_PC_APP_UPDATE_URL must be a valid HTTPS URL');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !parsed.hostname) {
    throw new Error('IMCODES_PC_APP_UPDATE_URL must be an HTTPS URL without credentials');
  }
  return raw.replace(/\/+$/u, '');
}

/**
 * Build the electron-builder configuration object for `apps/pc-app/`.
 * Kept pure so unit tests can assert nested binaries, `extraResources`, single
 * `afterSign` notarization (`mac.notarize: false`), and Windows NSIS/sign wiring.
 */
export function createPcAppElectronBuilderConfig({
  platform,
  macArch = process.arch === 'arm64' ? 'arm64' : 'x64',
  winArch = 'x64',
  linuxArch = 'x64',
  outDir = 'release',
  macStageDir = resolve(REPO_ROOT, '.pc-app-stage', 'darwin'),
  winStageDir = resolve(REPO_ROOT, '.pc-app-stage', 'win32'),
  linuxStageDir = resolve(REPO_ROOT, '.pc-app-stage', 'linux'),
  includeMlxSpeech,
  includeLocalAutomation,
  includeVisionOcr,
  includeDaemonRuntime,
  version,
  env = process.env,
  updateUrl = resolvePcAppUpdateUrl(env),
  afterPackHook = PC_APP_AFTER_PACK_HOOK,
  afterSignHook = PC_APP_AFTER_SIGN_HOOK,
  winSignHook = PC_APP_WIN_SIGN_HOOK,
} = {}) {
  const targetPlatform = platform || env.IMCODES_PC_APP_TARGET_PLATFORM?.trim() || process.platform;
  const macSigning = targetPlatform === 'darwin'
    ? resolveMacosSigningOptions(env)
    : resolveMacosSigningOptions({ ...env, IMCODES_PC_APP_REQUIRE_SIGNING: '0' });
  const winSigning = targetPlatform === 'win32'
    ? resolveWindowsSigningConfig(env)
    : null;
  const shouldIncludeMlxBinary = includeMlxSpeech ?? existsSync(join(macStageDir, 'imcodes-speech-mlx'));
  const shouldIncludeLocalAutomation = includeLocalAutomation ?? existsSync(join(macStageDir, 'imcodes-local-automation'));
  const shouldIncludeVisionOcr = includeVisionOcr ?? existsSync(join(macStageDir, 'imcodes-vision-ocr'));
  const shouldIncludeDaemonRuntime = includeDaemonRuntime ?? existsSync(join(macStageDir, 'daemon-runtime'));
  const shouldIncludeDaemonRuntimeOpencode = shouldIncludeDaemonRuntime
    && existsSync(join(macStageDir, 'daemon-runtime', 'bin', 'opencode'));
  const macBinaries = [
    ...PC_APP_MAC_NESTED_BINARIES,
    ...(shouldIncludeMlxBinary ? [PC_APP_MAC_MLX_BINARY] : []),
    ...(shouldIncludeLocalAutomation ? [PC_APP_MAC_LOCAL_AUTOMATION_BINARY] : []),
    ...(shouldIncludeVisionOcr ? [PC_APP_MAC_VISION_OCR_BINARY] : []),
    ...(shouldIncludeDaemonRuntime ? [PC_APP_MAC_DAEMON_RUNTIME_NODE] : []),
    ...(shouldIncludeDaemonRuntimeOpencode ? [PC_APP_MAC_DAEMON_RUNTIME_OPENCODE] : []),
  ];
  const macX64ArchFiles = PC_APP_MAC_MLX_BINARY;
  const macExtraStageResource = macArch === 'universal' && shouldIncludeDaemonRuntime
    ? {
      from: macStageDir,
      to: '.',
      filter: ['**/*', '!daemon-runtime', '!daemon-runtime/**'],
    }
    : {
      from: macStageDir,
      to: '.',
    };
  return {
    appId: PC_APP_BUNDLE_ID,
    productName: PC_APP_PRODUCT_NAME,
    protocols: [
      {
        name: 'IM.codes',
        schemes: ['imcodes'],
      },
    ],
    asar: true,
    npmRebuild: false,
    buildDependenciesFromSource: false,
    ...(version ? { extraMetadata: { version } } : {}),
    publish: [{ provider: 'generic', url: updateUrl }],
    directories: {
      output: outDir,
      buildResources: resolve(PC_APP_DIR, 'build'),
    },
    files: [
      'dist/src/**/*',
      'dist/build-config.json',
      'build/icon.png',
      'package.json',
    ],
    afterPack: afterPackHook,
    afterSign: afterSignHook,
    mac: {
      icon: PC_APP_MAC_ICON,
      category: 'public.app-category.developer-tools',
      artifactName: 'IM.codes-${version}-${arch}.${ext}',
      target: [
        { target: 'dmg', arch: [macArch] },
        { target: 'zip', arch: [macArch] },
      ],
      x64ArchFiles: macX64ArchFiles,
      binaries: macBinaries,
      entitlements: PC_APP_MAC_ENTITLEMENTS,
      entitlementsInherit: PC_APP_MAC_ENTITLEMENTS_INHERIT,
      extendInfo: {
        LSHasLocalizedDisplayName: true,
        CFBundleLocalizations: ['en', 'zh-Hans', 'zh-Hant'],
        NSMicrophoneUsageDescription: 'IM.codes needs microphone access for voice dictation and audio input.',
        NSSpeechRecognitionUsageDescription: 'IM.codes needs speech recognition access to transcribe your voice in chat.',
        NSScreenCaptureUsageDescription: 'IM.codes needs screen recording access for screenshots, annotations, and area recording.',
        NSBluetoothAlwaysUsageDescription: 'IM.codes needs Bluetooth access to detect paired devices for proximity lock and unlock.',
        NSLocalNetworkUsageDescription: 'IM.codes needs local network access to discover and control paired iOS devices over Wi-Fi.',
      },
      hardenedRuntime: macSigning.hardenedRuntime,
      ...(macSigning.identity !== undefined ? { identity: macSigning.identity } : {}),
      gatekeeperAssess: false,
      strictVerify: true,
      // Single notarization point lives in `afterSign` -> `macos-release-signing.mjs notarize <app>`.
      // Never enable electron-builder's @electron/notarize or duplicate dmg notarization.
      notarize: false,
      extraResources: [
        macExtraStageResource,
        {
          from: PC_APP_MAC_LPROJ_DIR,
          to: '.',
        },
      ],
    },
    dmg: {
      artifactName: 'IM.codes-${version}-${arch}.${ext}',
    },
    win: {
      icon: PC_APP_WIN_ICON,
      target: [{ target: 'nsis', arch: [winArch] }],
      executableName: 'IM.codes',
      signtoolOptions: {
        signingHashAlgorithms: ['sha256'],
        sign: winSignHook,
        ...(winSigning?.configured ? { publisherName: [...AZURE_ARTIFACT_SIGNING_PUBLISHER_NAMES] } : {}),
      },
      extraResources: [
        {
          from: winStageDir,
          to: '.',
        },
      ],
    },
    linux: {
      icon: PC_APP_PNG_ICON,
      target: [{ target: 'AppImage', arch: [linuxArch] }],
      extraResources: [
        {
          from: linuxStageDir,
          to: '.',
        },
      ],
    },
    nsis: {
      oneClick: false,
      perMachine: true,
      allowToChangeInstallationDirectory: true,
      include: PC_APP_WIN_INSTALLER_NSH,
      artifactName: 'IM.codes-Setup-${version}-${arch}.${ext}',
    },
  };
}

export default createPcAppElectronBuilderConfig();
