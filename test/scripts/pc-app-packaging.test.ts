import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { findPowerShell, runPowerShell } from '../node/powershell-test-helper.js';
// @ts-expect-error ESM hook module
import {
  MACOS_RELEASE_SIGNING_SCRIPT,
  resolveMacosAppBundlePath,
  resolveMacosNotaryState,
  runAfterSign,
} from '../../apps/pc-app/scripts/after-sign.mjs';
// @ts-expect-error ESM hook module
import {
  resolveWindowsSigningConfig,
  runWindowsSign,
  WINDOWS_SIGN_SCRIPT,
} from '../../apps/pc-app/scripts/win-sign.mjs';
// @ts-expect-error ESM config module
import {
  createPcAppElectronBuilderConfig,
  DEFAULT_PC_APP_UPDATE_URL,
  PC_APP_AFTER_SIGN_HOOK,
  PC_APP_BUNDLE_ID,
  PC_APP_MAC_DAEMON_RUNTIME_GLOB,
  PC_APP_MAC_DAEMON_RUNTIME_NODE,
  PC_APP_MAC_DAEMON_RUNTIME_OPENCODE,
  PC_APP_MAC_ICON,
  PC_APP_MAC_LPROJ_DIR,
  PC_APP_MAC_MLX_BINARY,
  PC_APP_MAC_NESTED_BINARIES,
  PC_APP_PNG_ICON,
  PC_APP_PRODUCT_NAME,
  PC_APP_WIN_ICON,
  PC_APP_WIN_INSTALLER_NSH,
  PC_APP_WIN_SIGN_HOOK,
  resolveMacosSigningOptions,
  resolvePcAppUpdateUrl,
} from '../../apps/pc-app/electron-builder.config.mjs';
// @ts-expect-error ESM script module
import {
  assertBundledDaemonRuntimeLayout,
  assertUniversalMacosDaemonRuntimeBinaries,
  buildLinuxSpeechHelper,
  buildMacosPcAppPkg,
  buildMacosSpeechHelper,
  buildMacosSpeechMlxHelper,
  buildPcAppNodeExeEnv,
  buildWindowsSpeechHelper,
  collectRequiredWinCrtDlls,
  DEFAULT_DARWIN_SYSTEM_PATH,
  DEFAULT_SPEECH_MLX_PKG_DIR,
  ensureWindowsStagedDaemonRuntimeSigned,
  fetchVerifiedDaemonRuntimeFromR2,
  fetchVerifiedEdgeArtifactsForPcApp,
  MACOS_CODESIGN_RETRY_SHIM_SCRIPT,
  mergeUniversalMacosDaemonRuntime,
  parseBuildPcAppArgs,
  readPeMachine,
  renderMacosPcAppDistributionXml,
  renderMacosPcAppPostinstallScript,
  REQUIRED_WIN_ASR_DLLS,
  REQUIRED_WIN_CRT_DLLS,
  resealMacosAppSpeechHelper,
  resolveElectronBuilderMacAppPath,
  resolveWinVcRedistDirs,
  runBuildPcApp,
  stagePcAppResources,
  updateMacosLatestYamlWithPkg,
  validateSafeArtifactRelativePath,
  verifyPackagedDaemonRuntime,
  verifyPackagedLinuxDir,
  verifyPackagedMacosApp,
  verifyPackagedWindowsDir,
  withMacosCodesignRetryShim,
} from '../../scripts/build-pc-app.mjs';
// @ts-expect-error ESM shim module
import {
  DEFAULT_MACOS_CODESIGN_BIN,
  resolveCodesignToolPath,
  runMacosCodesignRetryShim,
} from '../../scripts/macos-codesign-retry-shim.mjs';
// @ts-expect-error ESM script module
import { createArchiveFromDir } from '../../scripts/daemon-runtime-artifacts.mjs';
// @ts-expect-error ESM script module
import {
  renderLocaleServersIni,
  renderWindowsEdgeInstallPs1,
  writeLocaleServersIni,
} from '../../apps/pc-app/scripts/write-build-config.mjs';
// @ts-expect-error ESM script module
import {
  BUNDLED_TMUX_REQUIRED_TERMS,
  BUNDLED_TMUX_SOURCES,
} from '../../scripts/build-macos-bundled-tmux.mjs';

const tempDirs: string[] = [];

interface AppBuilderLibModule {
  Packager: new (
    options: { projectDir: string; config: Record<string, unknown> },
    cancellationToken: unknown,
  ) => { validateConfig(): Promise<void> };
  CancellationToken: new () => unknown;
}

function loadOptionalAppBuilderLib(
  loader: (id: string) => unknown = createRequire(resolve('apps/pc-app/package.json')),
): AppBuilderLibModule | null {
  try {
    return loader('app-builder-lib') as AppBuilderLibModule;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    const message = err instanceof Error ? err.message : String(err);
    if (code === 'MODULE_NOT_FOUND' && message.includes("'app-builder-lib'")) {
      return null;
    }
    throw err;
  }
}

function makeTempDir(prefix = 'imcodes-pc-app-pkg-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTmuxFixture(root: string): string {
  mkdirSync(join(root, 'bin'), { recursive: true });
  mkdirSync(join(root, 'licenses'), { recursive: true });
  writeFileSync(join(root, 'bin', 'tmux'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  for (const term of BUNDLED_TMUX_REQUIRED_TERMS as readonly string[]) {
    const sub = term.charCodeAt(0).toString(16).padStart(2, '0');
    mkdirSync(join(root, 'terminfo', sub), { recursive: true });
    writeFileSync(join(root, 'terminfo', sub, term), Buffer.from([0x1a, 0x01, 0x00, 0x00]));
  }
  for (const pkg of Object.values(BUNDLED_TMUX_SOURCES) as Array<{ licenseOutFilename: string }>) {
    writeFileSync(join(root, 'licenses', pkg.licenseOutFilename), `${pkg.licenseOutFilename}\n`, 'utf8');
  }
  return root;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('PC App V1 Phase D packaging, afterSign, and verification', () => {
  it('afterSign invokes macos-release-signing.mjs notarize directly with .app path (never .zip or .dmg)', async () => {
    const work = makeTempDir();
    const appPath = join(work, 'IM.codes.app');
    mkdirSync(join(appPath, 'Contents'), { recursive: true });

    const execMock = vi.fn();
    const result = await runAfterSign(
      {
        electronPlatformName: 'darwin',
        appOutDir: work,
        packager: { appInfo: { productFilename: 'IM.codes' } },
      },
      {
        execFileSync: execMock,
        nodeExecPath: '/usr/local/bin/node',
        env: {
          IMCODES_MACOS_NOTARY_KEY_PATH: '/tmp/notary.p8',
          IMCODES_MACOS_NOTARY_KEY_ID: 'KEY123',
          IMCODES_MACOS_NOTARY_ISSUER: 'ISSUER456',
        },
      },
    );

    expect(result).toEqual({ skipped: false, notarized: true, appPath });
    expect(execMock).toHaveBeenCalledTimes(1);
    const [cmd, args] = execMock.mock.calls[0]!;
    expect(cmd).toBe('/usr/local/bin/node');
    expect(args).toEqual([MACOS_RELEASE_SIGNING_SCRIPT, 'notarize', appPath]);
    expect(args[2]).toMatch(/\.app$/);
    expect(args[2]).not.toMatch(/\.(zip|dmg)$/i);
  });

  it('afterSign skips cleanly when unconfigured, rejects partial config, and fails closed when require-notarize is set', async () => {
    const work = makeTempDir();
    const appPath = join(work, 'IM.codes.app');
    mkdirSync(appPath, { recursive: true });
    const ctx = {
      electronPlatformName: 'darwin',
      appOutDir: work,
      packager: { appInfo: { productFilename: 'IM.codes' } },
    };

    const execMock = vi.fn();
    const skipped = await runAfterSign(ctx, { execFileSync: execMock, env: {} });
    expect(skipped).toMatchObject({ skipped: true, reason: 'missing_notary_credentials', notarized: false });
    expect(execMock).not.toHaveBeenCalled();

    await expect(
      runAfterSign(ctx, {
        execFileSync: execMock,
        env: { IMCODES_MACOS_NOTARY_KEY_ID: 'ONLY_KEY_ID' },
      }),
    ).rejects.toThrow(/Partial macOS notarization config/);

    await expect(
      runAfterSign(ctx, {
        execFileSync: execMock,
        env: { IMCODES_PC_APP_REQUIRE_NOTARIZE: '1' },
      }),
    ).rejects.toThrow(/IMCODES_PC_APP_REQUIRE_NOTARIZE=1/);

    const winSkipped = await runAfterSign(
      { ...ctx, electronPlatformName: 'win32' },
      { execFileSync: execMock, env: { IMCODES_PC_APP_REQUIRE_NOTARIZE: '1' } },
    );
    expect(winSkipped).toEqual({ skipped: true, reason: 'non-darwin', notarized: false });

    const erroringExec = vi.fn(() => {
      throw new Error('notarytool rejected bundle');
    });
    await expect(
      runAfterSign(ctx, {
        execFileSync: erroringExec,
        env: {
          IMCODES_MACOS_NOTARY_KEY_PATH: '/tmp/notary.p8',
          IMCODES_MACOS_NOTARY_KEY_ID: 'KEY123',
          IMCODES_MACOS_NOTARY_ISSUER: 'ISSUER456',
        },
      }),
    ).rejects.toThrow(/notarytool rejected bundle/);

    expect(resolveMacosAppBundlePath(ctx)).toBe(appPath);
    expect(resolveMacosNotaryState({}).configured).toBe(false);
  });

  it('win-sign delegates to windows-sign-release-artifact.ps1 and validates paired thumbprint/sha256', async () => {
    const execMock = vi.fn();
    const exePath = 'C:\\build\\IM.codes-Setup-0.1.0-x64.exe';

    const skipped = await runWindowsSign({ path: exePath }, { execFileSync: execMock, env: {} });
    expect(skipped).toEqual({ skipped: true, signed: false, path: exePath });
    expect(execMock).not.toHaveBeenCalled();

    expect(() =>
      resolveWindowsSigningConfig({ IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT: 'a'.repeat(40) }),
    ).toThrow(/requires both/);

    await expect(
      runWindowsSign({ path: exePath }, { execFileSync: execMock, env: { IMCODES_PC_APP_REQUIRE_SIGNING: '1' } }),
    ).rejects.toThrow(/IMCODES_PC_APP_REQUIRE_SIGNING=1/);

    const thumbprint = '0123456789abcdef0123456789abcdef01234567';
    const sha256 = 'a'.repeat(64);
    const signed = await runWindowsSign(
      { path: exePath },
      {
        execFileSync: execMock,
        env: {
          SystemRoot: 'C:\\Windows',
          IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT: thumbprint,
          IMCODES_WINDOWS_SIGNING_CERT_SHA256: sha256,
        },
      },
    );
    expect(signed).toEqual({ skipped: false, signed: true, path: exePath });
    expect(execMock).toHaveBeenCalledTimes(1);
    const [psExe, psArgs] = execMock.mock.calls[0]!;
    expect(psExe).toContain('powershell.exe');
    expect(psArgs).toContain(WINDOWS_SIGN_SCRIPT);
    expect(psArgs).toContain('-Mode');
    expect(psArgs).toContain('Sign');
    expect(psArgs).toContain(exePath);
    expect(psArgs).toContain(thumbprint);
    expect(psArgs).toContain(sha256);

    const azureExec = vi.fn();
    const azureRes = await runWindowsSign(
      { path: exePath },
      {
        execFileSync: azureExec,
        env: {
          SystemRoot: 'C:\\Windows',
          IMCODES_WINDOWS_SIGNING_MODE: 'azure',
          IMCODES_AZURE_SIGNING_DLIB_PATH: 'C:\\tools\\Azure.CodeSigning.Dlib.dll',
          IMCODES_AZURE_SIGNING_METADATA_PATH: 'C:\\temp\\metadata.json',
          AZURE_CLIENT_ID: 'cid',
          AZURE_TENANT_ID: 'tid',
          AZURE_CLIENT_SECRET: 'secret',
        },
      },
    );
    expect(azureRes).toEqual({ skipped: false, signed: true, path: exePath });
    const [, azurePsArgs] = azureExec.mock.calls[0]!;
    expect(azurePsArgs).toContain('-SigningMode');
    expect(azurePsArgs).toContain('azure');
    expect(azurePsArgs).toContain('-AzureDlibPath');
    expect(azurePsArgs).toContain('C:\\tools\\Azure.CodeSigning.Dlib.dll');
    expect(azurePsArgs).toContain('-AzureMetadataPath');
    expect(azurePsArgs).toContain('C:\\temp\\metadata.json');
    expect(azurePsArgs).toContain('-ExpectedSignerIdentity');
    expect(azurePsArgs).toContain('azure:e4fb3774-a811-4ea7-a5ff-e64fa131fd69');
    expect(azurePsArgs).toContain('http://timestamp.acs.microsoft.com');
  });

  it('configures electron-builder with explicit nested binaries, single afterSign notarization, and per-user Windows NSIS', () => {
    const releaseSha1 = 'A'.repeat(40);
    const releaseCfg = createPcAppElectronBuilderConfig({
      macArch: 'universal',
      version: '0.1.0',
      env: { IMCODES_MACOS_SIGNING_IDENTITY: releaseSha1 },
    });

    expect(releaseCfg.mac.notarize).toBe(false);
    expect(releaseCfg.afterSign).toBe(PC_APP_AFTER_SIGN_HOOK);
    expect(releaseCfg.mac.binaries).toEqual([
      'Contents/Resources/bin/tmux',
      'Contents/Resources/imcodes',
      'Contents/Resources/imcodes-speech',
    ]);
    expect(PC_APP_MAC_NESTED_BINARIES).toEqual(releaseCfg.mac.binaries);
    expect(releaseCfg.mac.extendInfo.NSMicrophoneUsageDescription).toBeTruthy();
    expect(releaseCfg.mac.extendInfo.NSSpeechRecognitionUsageDescription).toBeTruthy();
    expect(releaseCfg.mac.extendInfo.LSHasLocalizedDisplayName).toBe(true);
    expect(releaseCfg.mac.extendInfo.CFBundleLocalizations).toEqual(['en', 'zh-Hans', 'zh-Hant']);
    expect(releaseCfg.mac.extraResources).toContainEqual({ from: PC_APP_MAC_LPROJ_DIR, to: '.' });
    expect(releaseCfg.productName).toBe(PC_APP_PRODUCT_NAME);
    expect(releaseCfg.appId).toBe(PC_APP_BUNDLE_ID);
    expect(releaseCfg.win.executableName).toBe('IM.codes');
    expect(releaseCfg.nsis.include).toBe(PC_APP_WIN_INSTALLER_NSH);
    const entitlementsMac = readFileSync('apps/pc-app/build/entitlements.mac.plist', 'utf8');
    const entitlementsInherit = readFileSync('apps/pc-app/build/entitlements.mac.inherit.plist', 'utf8');
    expect(entitlementsMac).toContain('com.apple.security.device.audio-input');
    expect(entitlementsInherit).toContain('com.apple.security.device.audio-input');
    expect(releaseCfg.mac.identity).toBe(releaseSha1);
    expect(releaseCfg.mac.hardenedRuntime).toBe(true);
    expect(releaseCfg.publish).toEqual([{ provider: 'generic', url: DEFAULT_PC_APP_UPDATE_URL }]);
    expect(releaseCfg.mac.target).toEqual([
      { target: 'dmg', arch: ['universal'] },
      { target: 'zip', arch: ['universal'] },
    ]);
    expect((releaseCfg as Record<string, unknown>).zip).toBeUndefined();
    expect(releaseCfg.mac.artifactName).toBe('IM.codes-${version}-${arch}.${ext}');
    expect(releaseCfg.dmg.artifactName).toBe('IM.codes-${version}-${arch}.${ext}');
    expect(releaseCfg.nsis.artifactName).toBe('IM.codes-Setup-${version}-${arch}.${ext}');
    expect(releaseCfg.win.target).toEqual([{ target: 'nsis', arch: ['x64'] }]);
    expect(resolvePcAppUpdateUrl({})).toBe('https://dl.im.codes/pc-app');
    expect(() => resolvePcAppUpdateUrl({ IMCODES_PC_APP_UPDATE_URL: 'http://dl.im.codes/pc-app' })).toThrow(/HTTPS/);
    expect(() => resolvePcAppUpdateUrl({ IMCODES_PC_APP_UPDATE_URL: 'https://user:pass@dl.im.codes/pc-app' })).toThrow(/credentials/);
    expect(releaseCfg.nsis.perMachine).toBe(true);
    expect(releaseCfg.win.signtoolOptions.sign).toBe(PC_APP_WIN_SIGN_HOOK);
    expect(releaseCfg.mac.icon).toBe(PC_APP_MAC_ICON);
    expect(releaseCfg.win.icon).toBe(PC_APP_WIN_ICON);
    expect(releaseCfg.files).toContain('build/icon.png');

    // Icon assets exist, carry valid magic headers (icns / ICO / PNG), and stay well under 2MB combined
    const icnsBuf = readFileSync(PC_APP_MAC_ICON);
    const icoBuf = readFileSync(PC_APP_WIN_ICON);
    const pngBuf = readFileSync(PC_APP_PNG_ICON);
    expect(icnsBuf.subarray(0, 4).toString('ascii')).toBe('icns');
    expect(icoBuf.subarray(0, 4)).toEqual(Buffer.from([0x00, 0x00, 0x01, 0x00]));
    expect(pngBuf.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(icnsBuf.length + icoBuf.length + pngBuf.length).toBeLessThan(2 * 1024 * 1024);

    const localOpts = resolveMacosSigningOptions({});
    expect(localOpts).toEqual({ identity: '-', hardenedRuntime: false, mode: 'ad-hoc' });
    expect(() => resolveMacosSigningOptions({ IMCODES_MACOS_SIGNING_IDENTITY: 'bad' })).toThrow(/40-character/);
    expect(() => resolveMacosSigningOptions({ IMCODES_PC_APP_REQUIRE_SIGNING: '1' })).toThrow(/REQUIRE_SIGNING=1/);
  });

  it('validates generated configs (and real electron-builder schema when installed), enforces platform-aware signing, and checks C++ include order', async () => {
    const appBuilder = loadOptionalAppBuilderLib();
    const pcAppDir = resolve('apps/pc-app');
    const releaseSha1 = 'A'.repeat(40);
    const winThumbprint = 'a'.repeat(40);
    const winSha256 = 'b'.repeat(64);

    // 1. Both darwin & win32 configs (with dev + prod update URLs) satisfy structural invariants
    //    and pass real electron-builder schema validation whenever app-builder-lib is installed.
    const darwinCfg = createPcAppElectronBuilderConfig({
      platform: 'darwin',
      macArch: 'universal',
      version: '0.1.0',
      env: {
        IMCODES_MACOS_SIGNING_IDENTITY: releaseSha1,
        IMCODES_PC_APP_UPDATE_URL: 'https://dl.im.codes/dev/pc-app',
      },
    });
    expect('zip' in darwinCfg).toBe(false);
    expect(darwinCfg.mac.artifactName).toBe('IM.codes-${version}-${arch}.${ext}');
    expect(darwinCfg.publish).toEqual([{ provider: 'generic', url: 'https://dl.im.codes/dev/pc-app' }]);

    const winCfg = createPcAppElectronBuilderConfig({
      platform: 'win32',
      winArch: 'x64',
      version: '0.1.0',
      env: {
        IMCODES_PC_APP_REQUIRE_SIGNING: '1',
        IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT: winThumbprint,
        IMCODES_WINDOWS_SIGNING_CERT_SHA256: winSha256,
        IMCODES_PC_APP_UPDATE_URL: 'https://dl.im.codes/pc-app',
      },
    });
    expect('zip' in winCfg).toBe(false);
    expect(winCfg.mac.identity).toBe('-');
    expect(winCfg.mac.hardenedRuntime).toBe(false);
    expect(winCfg.publish).toEqual([{ provider: 'generic', url: 'https://dl.im.codes/pc-app' }]);

    if (appBuilder) {
      await new appBuilder.Packager({ projectDir: pcAppDir, config: darwinCfg }, new appBuilder.CancellationToken()).validateConfig();
      await new appBuilder.Packager({ projectDir: pcAppDir, config: winCfg }, new appBuilder.CancellationToken()).validateConfig();

      // Negative schema proof: unknown top-level zip key must fail real schema validation
      const invalidWithZip = createPcAppElectronBuilderConfig({ platform: 'darwin', version: '0.1.0', env: {} });
      (invalidWithZip as Record<string, unknown>).zip = { artifactName: 'IM.codes-${version}-${arch}.${ext}' };
      await expect(
        new appBuilder.Packager({ projectDir: pcAppDir, config: invalidWithZip }, new appBuilder.CancellationToken()).validateConfig(),
      ).rejects.toThrow(/unknown property 'zip'/);
    }

    // 2. Platform-aware signing enforcement & top-level ESM import safety on Windows
    expect(() =>
      createPcAppElectronBuilderConfig({
        platform: 'win32',
        env: { IMCODES_PC_APP_REQUIRE_SIGNING: '1' },
      }),
    ).toThrow(/IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT/);
    expect(() =>
      createPcAppElectronBuilderConfig({
        platform: 'darwin',
        env: { IMCODES_PC_APP_REQUIRE_SIGNING: '1' },
      }),
    ).toThrow(/IMCODES_MACOS_SIGNING_IDENTITY/);

    const cleanImportEnv: Record<string, string | undefined> = { ...process.env };
    delete cleanImportEnv.IMCODES_MACOS_SIGNING_IDENTITY;
    delete cleanImportEnv.CSC_NAME;
    delete cleanImportEnv.CSC_LINK;
    const winImportRes = spawnSync(
      process.execPath,
      [
        '-e',
        "import('./apps/pc-app/electron-builder.config.mjs').then((m) => { if (!m.default?.win) process.exit(2); })",
      ],
      {
        encoding: 'utf8',
        env: {
          ...cleanImportEnv,
          IMCODES_PC_APP_TARGET_PLATFORM: 'win32',
          IMCODES_PC_APP_REQUIRE_SIGNING: '1',
          IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT: winThumbprint,
          IMCODES_WINDOWS_SIGNING_CERT_SHA256: winSha256,
        },
      },
    );
    expect(winImportRes.status, `top-level import failed: ${winImportRes.stderr}`).toBe(0);

    // End-to-end runBuildPcApp --platform win32 --require-sign without macOS signing vars
    const work = makeTempDir();
    const winExe = join(work, 'imcodes-node.exe');
    const winSpeechExe = join(work, 'imcodes-speech-win.exe');
    const winOut = join(work, 'release');
    const winStage = join(work, 'stage-win');
    writeFileSync(winExe, 'MZ-fake', 'utf8');
    writeFileSync(winSpeechExe, 'MZ-speech-win', 'utf8');
    const origThumb = process.env.IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT;
    const origSha = process.env.IMCODES_WINDOWS_SIGNING_CERT_SHA256;
    const origReqSign = process.env.IMCODES_PC_APP_REQUIRE_SIGNING;
    const origTargetPlat = process.env.IMCODES_PC_APP_TARGET_PLATFORM;
    process.env.IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT = winThumbprint;
    process.env.IMCODES_WINDOWS_SIGNING_CERT_SHA256 = winSha256;
    let passedWinConfig: Record<string, unknown> | null = null;
    const winBuildTimeline: string[] = [];
    const winBuildExecCalls: Array<{ cmd: string; args: string[] }> = [];
    try {
      await runBuildPcApp(
        {
          platform: 'win32',
          arch: 'x64',
          version: '0.1.0',
          nodeExe: winExe,
          outDir: winOut,
          stageDir: winStage,
          requireSign: true,
          requireNotarize: false,
          skipBuild: true,
          verifyOnly: false,
        },
        {
          platform: 'win32',
          env: { ...process.env, SystemRoot: 'C:\\Windows' },
          execFn: (cmd: string, args: string[]) => {
            winBuildTimeline.push('manifest');
            winBuildExecCalls.push({ cmd, args });
            return Buffer.alloc(0);
          },
          ensureBuiltNodeExeFn: () => winExe,
          ensureBuiltDaemonRuntimeFn: () => null,
          buildWindowsSpeechHelperFn: () => ({ binPath: winSpeechExe, runtimeDlls: [] }),
          electronBuilderBuildFn: async ({ config }: { config: Record<string, unknown> }) => {
            winBuildTimeline.push('electronBuilder');
            passedWinConfig = config;
            return [join(winOut, 'IM.codes-Setup-0.1.0-x64.exe')];
          },
          verifyPackagedWindowsDirFn: () => {
            winBuildTimeline.push('verify');
            return { ok: true };
          },
        },
      );
    } finally {
      if (origThumb === undefined) delete process.env.IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT;
      else process.env.IMCODES_WINDOWS_SIGNING_CERT_THUMBPRINT = origThumb;
      if (origSha === undefined) delete process.env.IMCODES_WINDOWS_SIGNING_CERT_SHA256;
      else process.env.IMCODES_WINDOWS_SIGNING_CERT_SHA256 = origSha;
      if (origReqSign === undefined) delete process.env.IMCODES_PC_APP_REQUIRE_SIGNING;
      else process.env.IMCODES_PC_APP_REQUIRE_SIGNING = origReqSign;
      if (origTargetPlat === undefined) delete process.env.IMCODES_PC_APP_TARGET_PLATFORM;
      else process.env.IMCODES_PC_APP_TARGET_PLATFORM = origTargetPlat;
    }
    expect(passedWinConfig).not.toBeNull();
    expect('zip' in passedWinConfig!).toBe(false);
    expect(winBuildTimeline).toEqual(['manifest', 'electronBuilder', 'verify']);
    expect(winBuildExecCalls).toHaveLength(1);
    expect(winBuildExecCalls[0]!.args).toContain('-Mode');
    expect(winBuildExecCalls[0]!.args).toContain('Manifest');
    expect(winBuildExecCalls[0]!.args).toContain('-RequestedExecutionLevel');
    expect(winBuildExecCalls[0]!.args).toContain('asInvoker');
    expect(winBuildExecCalls[0]!.args).toContain(join(winStage, 'imcodes.exe'));
    if (appBuilder) {
      await new appBuilder.Packager({ projectDir: pcAppDir, config: passedWinConfig! }, new appBuilder.CancellationToken()).validateConfig();
    }

    // Verify loadOptionalAppBuilderLib only suppresses MODULE_NOT_FOUND for app-builder-lib itself
    expect(loadOptionalAppBuilderLib(() => {
      const err = new Error("Cannot find module 'app-builder-lib'") as NodeJS.ErrnoException;
      err.code = 'MODULE_NOT_FOUND';
      throw err;
    })).toBeNull();
    expect(() => loadOptionalAppBuilderLib(() => {
      const err = new Error("Cannot find module 'broken-transitive-dep'") as NodeJS.ErrnoException;
      err.code = 'MODULE_NOT_FOUND';
      throw err;
    })).toThrow(/broken-transitive-dep/);
    expect(() => loadOptionalAppBuilderLib(() => {
      throw new SyntaxError('Unexpected token in electron-builder');
    })).toThrow(SyntaxError);

    // 3. Windows C++ speech helper header include order (<initguid.h>, <mmdeviceapi.h>, <propsys.h> before <functiondiscoverykeys_devpkey.h>)
    const winCpp = readFileSync('apps/pc-app/native/win/imcodes-speech-win.cpp', 'utf8');
    const idxWin = winCpp.indexOf('#include <windows.h>');
    const idxInitGuid = winCpp.indexOf('#include <initguid.h>');
    const idxMmDev = winCpp.indexOf('#include <mmdeviceapi.h>');
    const idxPropsys = winCpp.indexOf('#include <propsys.h>');
    const idxFuncKeys = winCpp.indexOf('#include <functiondiscoverykeys_devpkey.h>');
    expect(idxWin).toBeGreaterThan(-1);
    expect(idxInitGuid).toBeGreaterThan(idxWin);
    expect(idxMmDev).toBeGreaterThan(idxInitGuid);
    expect(idxPropsys).toBeGreaterThan(idxInitGuid);
    expect(idxFuncKeys).toBeGreaterThan(idxInitGuid);
    expect(idxFuncKeys).toBeGreaterThan(idxPropsys);
  });

  it('strips IMCODES_REQUIRE_COMPUTER_USE_HELPER and stages macOS/Windows extraResources cleanly', () => {
    const cleanEnv = buildPcAppNodeExeEnv({
      IMCODES_REQUIRE_COMPUTER_USE_HELPER: '1',
      PATH: '/usr/bin',
    });
    expect(cleanEnv.IMCODES_REQUIRE_COMPUTER_USE_HELPER).toBeUndefined();
    expect(cleanEnv.PATH).toBe('/usr/bin');

    const work = makeTempDir();
    const macExe = join(work, 'imcodes-node-macos');
    writeFileSync(macExe, '#!/bin/sh\necho 0.1.0\n', { mode: 0o755 });
    const macSpeech = join(work, 'imcodes-speech');
    writeFileSync(macSpeech, '#!/bin/sh\necho "{}"\n', { mode: 0o755 });
    const tmuxSrc = createTmuxFixture(join(work, 'tmux-src'));
    const macStage = join(work, 'stage-mac');

    const stagedMac = stagePcAppResources({
      platform: 'darwin',
      nodeExePath: macExe,
      tmuxDir: tmuxSrc,
      speechBinPath: macSpeech,
      stageDir: macStage,
    });
    expect(existsSync(stagedMac.imcodesPath)).toBe(true);
    expect(existsSync(stagedMac.speechBinPath!)).toBe(true);
    expect(existsSync(stagedMac.tmuxBin)).toBe(true);
    expect(existsSync(join(stagedMac.licensesDir, 'tmux-ISC.txt'))).toBe(true);

    // Missing imcodes fails closed
    expect(() =>
      stagePcAppResources({
        platform: 'darwin',
        nodeExePath: join(work, 'missing-imcodes'),
        tmuxDir: tmuxSrc,
        stageDir: macStage,
      }),
    ).toThrow(/Standalone daemon binary missing/);

    // Missing bin/tmux fails closed
    const badTmux = makeTempDir();
    expect(() =>
      stagePcAppResources({
        platform: 'darwin',
        nodeExePath: macExe,
        tmuxDir: badTmux,
        stageDir: macStage,
      }),
    ).toThrow(/Bundled tmux binary missing/);

    const winExe = join(work, 'imcodes-node.exe');
    const winSpeechExe = join(work, 'win-bin', 'imcodes-speech-win.exe');
    const winSpeechDll = join(work, 'win-bin', 'onnxruntime.dll');
    const winDirectMlDll = join(work, 'win-bin', 'DirectML.dll');
    const winVcRedistRoot = join(work, 'vc-redist');
    const winVcX64Crt = join(winVcRedistRoot, 'x64', 'Microsoft.VC143.CRT');
    mkdirSync(join(work, 'win-bin'), { recursive: true });
    mkdirSync(winVcX64Crt, { recursive: true });
    writeFileSync(winExe, 'MZ-fake-exe', 'utf8');
    writeFileSync(winSpeechExe, 'MZ-speech-win', 'utf8');
    writeFileSync(winSpeechDll, 'MZ-ort-dll', 'utf8');
    writeFileSync(winDirectMlDll, 'MZ-dml-dll', 'utf8');
    for (const crtDll of REQUIRED_WIN_CRT_DLLS) {
      writeFileSync(join(winVcX64Crt, crtDll), `MZ-${crtDll}`, 'utf8');
    }
    writeFileSync(join(winVcX64Crt, 'vcruntime140d.dll'), 'MZ-debug-vcrt', 'utf8');
    writeFileSync(join(winVcX64Crt, 'msvcp140d.dll'), 'MZ-debug-msvcp', 'utf8');

    const builtWinSpeech = buildWindowsSpeechHelper({
      outDir: join(work, 'out-win-speech'),
      env: { IMCODES_WIN_SPEECH_BIN_PATH: winSpeechExe, VCToolsRedistDir: winVcRedistRoot },
    });
    expect(builtWinSpeech).not.toBeNull();
    expect(existsSync(builtWinSpeech!.binPath)).toBe(true);
    expect(builtWinSpeech!.runtimeDlls.some((p) => p.endsWith('onnxruntime.dll'))).toBe(true);
    expect(builtWinSpeech!.runtimeDlls.some((p) => p.endsWith('DirectML.dll'))).toBe(true);
    for (const crtDll of REQUIRED_WIN_CRT_DLLS) {
      expect(builtWinSpeech!.runtimeDlls.some((p) => p.endsWith(crtDll))).toBe(true);
    }
    expect(existsSync(join(work, 'out-win-speech', 'vcruntime140d.dll'))).toBe(false);
    expect(existsSync(join(work, 'out-win-speech', 'msvcp140d.dll'))).toBe(false);

    const stagedWin = stagePcAppResources({
      platform: 'win32',
      nodeExePath: winExe,
      winSpeechBinPath: builtWinSpeech!.binPath,
      winSpeechRuntimeDlls: builtWinSpeech!.runtimeDlls,
      stageDir: join(work, 'stage-win'),
      // Plain-text 'MZ-fake-exe' fixture must not invoke real mt.exe on native Windows hosts.
      hostPlatform: 'darwin',
    });
    expect(existsSync(stagedWin.imcodesPath)).toBe(true);
    expect(existsSync(join(work, 'stage-win', 'imcodes-speech-win.exe'))).toBe(true);
    expect(existsSync(join(work, 'stage-win', 'onnxruntime.dll'))).toBe(true);
    expect(existsSync(join(work, 'stage-win', 'DirectML.dll'))).toBe(true);
    for (const crtDll of REQUIRED_WIN_CRT_DLLS) {
      expect(existsSync(join(work, 'stage-win', crtDll))).toBe(true);
    }
    expect(existsSync(join(work, 'stage-win', 'vcruntime140d.dll'))).toBe(false);
    expect(existsSync(join(work, 'stage-win', 'msvcp140d.dll'))).toBe(false);

    // Non-win32 host skips Windows mt.exe manifest rewrite safely
    const nonWinExec = vi.fn();
    stagePcAppResources({
      platform: 'win32',
      nodeExePath: winExe,
      stageDir: join(work, 'stage-win-nonwin-host'),
      hostPlatform: 'darwin',
      execFn: nonWinExec,
      env: { ...process.env, SystemRoot: '' },
    });
    expect(nonWinExec).not.toHaveBeenCalled();

    // Missing SystemRoot fails closed when Windows manifest rewrite actually runs
    expect(() =>
      stagePcAppResources({
        platform: 'win32',
        nodeExePath: winExe,
        stageDir: join(work, 'stage-win-no-sysroot'),
        hostPlatform: 'win32',
        execFn: vi.fn(),
        env: {},
      }),
    ).toThrow(/SystemRoot is required for Windows imcodes\.exe manifest rewrite/);

    // Windows host rewrites staged imcodes.exe manifest to asInvoker via windows-sign-release-artifact.ps1
    const winManifestCalls: Array<{ cmd: string; args: string[] }> = [];
    const stagedWinWithManifest = stagePcAppResources({
      platform: 'win32',
      nodeExePath: winExe,
      stageDir: join(work, 'stage-win-manifest'),
      hostPlatform: 'win32',
      env: { ...process.env, SystemRoot: 'C:\\Windows' },
      execFn: (cmd: string, args: string[]) => {
        winManifestCalls.push({ cmd, args });
        return Buffer.alloc(0);
      },
    });
    expect(winManifestCalls).toHaveLength(1);
    expect(winManifestCalls[0]!.cmd).toBe(
      join('C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    );
    expect(winManifestCalls[0]!.args).toContain(join(process.cwd(), 'scripts', 'windows-sign-release-artifact.ps1'));
    expect(winManifestCalls[0]!.args).toContain('-Mode');
    expect(winManifestCalls[0]!.args).toContain('Manifest');
    expect(winManifestCalls[0]!.args).toContain('-RequestedExecutionLevel');
    expect(winManifestCalls[0]!.args).toContain('asInvoker');
    expect(winManifestCalls[0]!.args).toContain(stagedWinWithManifest.imcodesPath);
    expect(winManifestCalls[0]!.args).not.toContain(winExe);
  });

  it('verifyPackagedMacosApp enforces Gate 1-4, nested codesign, optional stapler validate, and clean daemon run', () => {
    const work = makeTempDir();
    const appPath = join(work, 'IM.codes.app');
    const resDir = join(appPath, 'Contents', 'Resources');
    createTmuxFixture(resDir);
    const bundledImcodes = join(resDir, 'imcodes');
    writeFileSync(bundledImcodes, '#!/bin/sh\necho 0.1.0\n', { mode: 0o755 });
    const bundledSpeech = join(resDir, 'imcodes-speech');
    writeFileSync(bundledSpeech, '#!/bin/sh\necho "{}"\n', { mode: 0o755 });
    const bundledAppUpdateYml = join(resDir, 'app-update.yml');
    writeFileSync(
      bundledAppUpdateYml,
      'provider: generic\nurl: https://dl.im.codes/pc-app\nupdaterCacheDirName: imcodes-pc-app-updater\n',
      'utf8',
    );

    const calls: Array<{ cmd: string; args: string[] }> = [];
    const mockExec = vi.fn((cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      if (cmd === '/usr/bin/lipo') return 'arm64 x86_64\n';
      if (cmd === '/usr/bin/otool') {
        return `${join(resDir, 'bin', 'tmux')}:\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1356.0.0)\n`;
      }
      if (cmd === bundledImcodes) return '0.1.0\n';
      return '';
    });

    const report = verifyPackagedMacosApp(appPath, {
      execFn: mockExec,
      requireNotarized: true,
    });
    expect(report.codesignVerified).toBe(true);
    expect(report.stapleValidated).toBe(true);
    expect(report.daemonVersion).toBe('0.1.0');
    expect(calls.some((c) => c.cmd === 'codesign' && c.args.includes(join(resDir, 'bin', 'tmux')))).toBe(true);
    expect(calls.some((c) => c.cmd === 'codesign' && c.args.includes(bundledImcodes))).toBe(true);
    expect(calls.some((c) => c.cmd === 'codesign' && c.args.includes(bundledSpeech))).toBe(true);
    expect(calls.some((c) => c.cmd === 'codesign' && c.args.includes('--deep') && c.args.includes(appPath))).toBe(true);
    expect(calls.some((c) => c.cmd === 'xcrun' && c.args[0] === 'stapler' && c.args[1] === 'validate')).toBe(true);

    // Negative: codesign Gate 3 failure propagates
    const failCodesignExec = vi.fn((cmd: string, args: string[]) => {
      if (cmd === '/usr/bin/lipo') return 'arm64 x86_64\n';
      if (cmd === '/usr/bin/otool') {
        return `${join(resDir, 'bin', 'tmux')}:\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1356.0.0)\n`;
      }
      if (cmd === 'codesign' && args.includes('--deep')) {
        throw new Error('code object is not signed at all');
      }
      if (cmd === bundledImcodes) return '0.1.0\n';
      return '';
    });
    expect(() => verifyPackagedMacosApp(appPath, { execFn: failCodesignExec })).toThrow(/not signed/);

    // Negative: missing imcodes fails closed
    rmSync(bundledImcodes);
    expect(() => verifyPackagedMacosApp(appPath, { execFn: mockExec })).toThrow(/Bundled imcodes daemon missing/);

    // Negative: missing execution bit fails closed
    writeFileSync(bundledImcodes, '#!/bin/sh\necho 0.1.0\n', { mode: 0o644 });
    chmodSync(bundledImcodes, 0o644);
    expect(() => verifyPackagedMacosApp(appPath, { execFn: mockExec })).toThrow();

    // Restore executable imcodes for app-update.yml checks
    writeFileSync(bundledImcodes, '#!/bin/sh\necho 0.1.0\n', { mode: 0o755 });
    chmodSync(bundledImcodes, 0o755);

    // Negative: missing, empty, whitespace-only, missing-url, and directory app-update.yml fail closed when required
    rmSync(bundledAppUpdateYml);
    expect(() => verifyPackagedMacosApp(appPath, { execFn: mockExec, requireNotarized: true })).toThrow(
      /Bundled app-update\.yml missing/,
    );
    expect(() => verifyPackagedMacosApp(appPath, { execFn: mockExec, requireAppUpdateYml: true })).toThrow(
      /Bundled app-update\.yml missing/,
    );
    // Default requireNotarized: false does not require app-update.yml
    expect(verifyPackagedMacosApp(appPath, { execFn: mockExec }).codesignVerified).toBe(true);
    // Explicit requireAppUpdateYml: false allows skipping even when requireNotarized: true
    expect(verifyPackagedMacosApp(appPath, { execFn: mockExec, requireNotarized: true, requireAppUpdateYml: false }).stapleValidated).toBe(true);

    writeFileSync(bundledAppUpdateYml, '', 'utf8');
    expect(() => verifyPackagedMacosApp(appPath, { execFn: mockExec, requireNotarized: true })).toThrow(
      /Bundled app-update\.yml is empty/,
    );
    writeFileSync(bundledAppUpdateYml, 'provider: generic\n', 'utf8');
    expect(() => verifyPackagedMacosApp(appPath, { execFn: mockExec, requireNotarized: true })).toThrow(
      /missing valid url entry/,
    );
    writeFileSync(bundledAppUpdateYml, 'provider: generic\nurl: ""\n', 'utf8');
    expect(() => verifyPackagedMacosApp(appPath, { execFn: mockExec, requireNotarized: true })).toThrow(
      /missing valid url entry/,
    );
    writeFileSync(bundledAppUpdateYml, 'url:\nupdaterCacheDirName: pc\n', 'utf8');
    expect(() => verifyPackagedMacosApp(appPath, { execFn: mockExec, requireNotarized: true })).toThrow(
      /missing valid url entry/,
    );
    writeFileSync(bundledAppUpdateYml, 'provider: generic\nurl: # unset\n', 'utf8');
    expect(() => verifyPackagedMacosApp(appPath, { execFn: mockExec, requireNotarized: true })).toThrow(
      /missing valid url entry/,
    );
    writeFileSync(bundledAppUpdateYml, 'provider: generic\nurl: invalid\n', 'utf8');
    expect(() => verifyPackagedMacosApp(appPath, { execFn: mockExec, requireNotarized: true })).toThrow(
      /missing valid url entry/,
    );
    writeFileSync(bundledAppUpdateYml, 'provider: generic\nurl: http://dl.im.codes/pc-app\n', 'utf8');
    expect(() => verifyPackagedMacosApp(appPath, { execFn: mockExec, requireNotarized: true })).toThrow(
      /missing valid url entry/,
    );
    writeFileSync(bundledAppUpdateYml, 'provider: generic\nurl: https://user:pass@dl.im.codes/pc-app\n', 'utf8');
    expect(() => verifyPackagedMacosApp(appPath, { execFn: mockExec, requireNotarized: true })).toThrow(
      /missing valid url entry/,
    );
    writeFileSync(bundledAppUpdateYml, 'provider: generic\nnested:\n  url: https://dl.im.codes/pc-app\n', 'utf8');
    expect(() => verifyPackagedMacosApp(appPath, { execFn: mockExec, requireNotarized: true })).toThrow(
      /missing valid url entry/,
    );
    writeFileSync(bundledAppUpdateYml, 'provider: generic\nurl: [unclosed\n', 'utf8');
    expect(() => verifyPackagedMacosApp(appPath, { execFn: mockExec, requireNotarized: true })).toThrow(
      /invalid YAML/,
    );
    // Valid quoted HTTPS URL (and inline YAML comment) pass verification
    writeFileSync(bundledAppUpdateYml, 'provider: generic\nurl: "https://dl.im.codes/pc-app" # production\n', 'utf8');
    expect(verifyPackagedMacosApp(appPath, { execFn: mockExec, requireNotarized: true }).stapleValidated).toBe(true);
    writeFileSync(bundledAppUpdateYml, "provider: generic\nurl: 'https://dl.im.codes/dev/pc-app'\n", 'utf8');
    expect(verifyPackagedMacosApp(appPath, { execFn: mockExec, requireNotarized: true }).stapleValidated).toBe(true);
    rmSync(bundledAppUpdateYml);
    mkdirSync(bundledAppUpdateYml);
    expect(() => verifyPackagedMacosApp(appPath, { execFn: mockExec, requireNotarized: true })).toThrow(
      /not a regular file/,
    );
  });

  it('verifyPackagedWindowsDir validates bundled imcodes.exe, installer exe, and Authenticode verification', () => {
    const work = makeTempDir();
    const winDir = join(work, 'win-unpacked');
    mkdirSync(join(winDir, 'resources'), { recursive: true });
    writeFileSync(join(winDir, 'IM.codes.exe'), 'MZ-app', 'utf8');
    writeFileSync(join(winDir, 'resources', 'imcodes.exe'), 'MZ-daemon', 'utf8');
    const installerExe = join(work, 'IM.codes-Setup-0.1.0-x64.exe');
    writeFileSync(installerExe, 'MZ-installer', 'utf8');

    const execMock = vi.fn(() => '0.1.0\n');
    const result = verifyPackagedWindowsDir(winDir, {
      installerExePath: installerExe,
      expectedSignerSha256: 'b'.repeat(64),
      execFn: execMock,
      env: { ...process.env, SystemRoot: 'C:\\Windows' },
    });
    expect(result.appExe).toBe(join(winDir, 'IM.codes.exe'));
    expect(result.bundledDaemon).toBe(join(winDir, 'resources', 'imcodes.exe'));
    expect(result.installerExePath).toBe(installerExe);
    expect(
      execMock.mock.calls.filter(([, args]) => Array.isArray(args) && args.includes('Verify')),
    ).toHaveLength(3);

    const azureVerifyExec = vi.fn(() => '0.1.0\n');
    verifyPackagedWindowsDir(winDir, {
      installerExePath: installerExe,
      execFn: azureVerifyExec,
      env: {
        SystemRoot: 'C:\\Windows',
        IMCODES_WINDOWS_SIGNING_MODE: 'azure',
        IMCODES_AZURE_SIGNING_DLIB_PATH: 'C:\\tools\\Azure.CodeSigning.Dlib.dll',
        IMCODES_AZURE_SIGNING_METADATA_PATH: 'C:\\temp\\metadata.json',
        AZURE_CLIENT_ID: 'cid',
        AZURE_TENANT_ID: 'tid',
        AZURE_CLIENT_SECRET: 'secret',
      },
    });
    const azureVerifyCalls = azureVerifyExec.mock.calls.filter(([, args]) => Array.isArray(args) && args.includes('Verify'));
    expect(azureVerifyCalls).toHaveLength(3);
    for (const [, args] of azureVerifyCalls) {
      expect(args).toContain('-SigningMode');
      expect(args).toContain('azure');
      expect(args).toContain('-ExpectedSignerIdentity');
      expect(args).toContain('azure:e4fb3774-a811-4ea7-a5ff-e64fa131fd69');
    }

    // On win32, verifyPackagedWindowsDir verifies asInvoker manifest on bundled imcodes.exe
    const win32Calls: Array<{ cmd: string; args: string[] }> = [];
    const win32Exec = vi.fn((cmd: string, args: string[]) => {
      win32Calls.push({ cmd, args });
      if (args[0] === '--version') return '0.1.0\n';
      return '';
    });
    const win32Result = verifyPackagedWindowsDir(winDir, {
      installerExePath: installerExe,
      expectedSignerSha256: 'b'.repeat(64),
      platform: 'win32',
      execFn: win32Exec,
      env: { ...process.env, SystemRoot: 'C:\\Windows' },
    });
    expect(win32Result.manifestVerified).toBe(true);
    const manifestVerifyCall = win32Calls.find(
      (c) => c.args.includes('-Mode') && c.args.includes('Manifest') && c.args.includes('-VerifyOnly'),
    );
    expect(manifestVerifyCall).toBeDefined();
    expect(manifestVerifyCall!.args).toContain('-RequestedExecutionLevel');
    expect(manifestVerifyCall!.args).toContain('asInvoker');
    expect(manifestVerifyCall!.args).toContain(join(winDir, 'resources', 'imcodes.exe'));

    // Fail closed when SystemRoot is missing on win32 manifest verification
    expect(() =>
      verifyPackagedWindowsDir(winDir, {
        platform: 'win32',
        execFn: (_cmd: string, args: string[]) => (args[0] === '--version' ? '0.1.0\n' : ''),
        env: {},
      }),
    ).toThrow(/SystemRoot is required for Windows imcodes\.exe manifest verification/);

    // Fail closed when manifest verification fails (e.g. bundled imcodes.exe still requires Administrator)
    expect(() =>
      verifyPackagedWindowsDir(winDir, {
        platform: 'win32',
        env: { ...process.env, SystemRoot: 'C:\\Windows' },
        execFn: (_cmd: string, args: string[]) => {
          if (args[0] === '--version') return '0.1.0\n';
          if (args.includes('-VerifyOnly')) {
            throw new Error('The PE application manifest does not declare level=asInvoker.');
          }
          return '';
        },
      }),
    ).toThrow(/does not declare level=asInvoker/);

    // Controlled-node builds retain requireAdministrator default while PS script enforces XML manifest parsing
    const psScript = readFileSync('scripts/windows-sign-release-artifact.ps1', 'utf8');
    expect(psScript).toContain("[switch]$VerifyOnly");
    expect(psScript).toContain("if ($VerifyOnly -and $Mode -ne 'Manifest')");
    expect(psScript).toContain("[ValidateSet('asInvoker', 'requireAdministrator', 'highestAvailable')]");
    expect(psScript).toContain("[string]$RequestedExecutionLevel = 'requireAdministrator'");
    expect(psScript).toContain('function Parse-ManifestXmlDocument');
    expect(psScript).toContain('function Resolve-ManifestExecutionLevelNode');
    expect(psScript).toContain('function Assert-ManifestExecutionLevel');
    expect(psScript).toContain('function Set-ManifestExecutionLevel');
    expect(psScript).toContain('[System.Xml.DtdProcessing]::Prohibit');
    expect(psScript).toContain('/asm1:assembly/asm3:trustInfo/asm3:security/asm3:requestedPrivileges/asm3:requestedExecutionLevel');
    expect(psScript).toContain('/asm1:assembly/asm2:trustInfo/asm2:security/asm3:requestedPrivileges/asm3:requestedExecutionLevel');
    const buildNodeExeScript = readFileSync('scripts/build-node-exe.mjs', 'utf8');
    expect(buildNodeExeScript).toContain("runWindowsReleaseSigning('Manifest', outPath)");
    expect(buildNodeExeScript).not.toContain("'-RequestedExecutionLevel', 'asInvoker'");
    const buildWinInstallerScript = readFileSync('scripts/build-windows-installer.mjs', 'utf8');
    expect(buildWinInstallerScript).not.toContain("'-RequestedExecutionLevel', 'asInvoker'");

    rmSync(join(winDir, 'resources', 'imcodes.exe'));
    expect(() => verifyPackagedWindowsDir(winDir)).toThrow(/Bundled imcodes\.exe missing/);
  });

  const pwshBin = findPowerShell()
    ?? (process.platform === 'win32'
      ? (() => {
          const candidate = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
          return existsSync(candidate) ? candidate : null;
        })()
      : null);

  it.skipIf(!pwshBin)('windows-sign-release-artifact.ps1 XML manifest helpers reject decoys/mismatches and accept/rewrite valid manifests', () => {
    const psPath = resolve('scripts/windows-sign-release-artifact.ps1');
    const psRaw = readFileSync(psPath, 'utf8');
    const startIdx = psRaw.indexOf('function Parse-ManifestXmlDocument {');
    const endIdx = psRaw.indexOf("if ($Mode -eq 'Manifest') {");
    expect(startIdx).toBeGreaterThan(-1);
    expect(endIdx).toBeGreaterThan(startIdx);
    const fnDefs = psRaw.slice(startIdx, endIdx);

    const work = makeTempDir();
    const outManifest = join(work, 'updated.manifest');
    const decoyAdminManifest = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <description><![CDATA[<requestedExecutionLevel level="asInvoker"/>]]></description>
  <!-- <requestedExecutionLevel level="asInvoker"/> -->
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security>
      <requestedPrivileges>
        <requestedExecutionLevel level="requireAdministrator" uiAccess="false"/>
      </requestedPrivileges>
    </security>
  </trustInfo>
  <compatibility xmlns="urn:schemas-microsoft-com:compatibility.v1">
    <application><supportedOS Id="{8e0f7a12-bfb3-4fe8-b9a5-48fd50a15a9a}"/></application>
  </compatibility>
</assembly>`;
    const validWhitespaceManifest = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security>
      <requestedPrivileges>
        <requestedExecutionLevel level = "asInvoker" uiAccess="false" />
      </requestedPrivileges>
    </security>
  </trustInfo>
</assembly>`;
    const wrongCaseManifest = validWhitespaceManifest.replace('"asInvoker"', '"asinvoker"');
    const missingNodeManifest = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <description><![CDATA[<requestedExecutionLevel level="asInvoker"/>]]></description>
</assembly>`;
    const duplicateNodeManifest = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security>
      <requestedPrivileges>
        <requestedExecutionLevel level="asInvoker" uiAccess="false"/>
        <requestedExecutionLevel level="requireAdministrator" uiAccess="false"/>
      </requestedPrivileges>
    </security>
  </trustInfo>
</assembly>`;
    const emptyNsExecLevelManifest = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security>
      <requestedPrivileges>
        <requestedExecutionLevel xmlns="" level="asInvoker" uiAccess="false"/>
      </requestedPrivileges>
    </security>
  </trustInfo>
</assembly>`;
    const emptyNsPrivManifest = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security>
      <requestedPrivileges xmlns="">
        <requestedExecutionLevel level="asInvoker" uiAccess="false"/>
      </requestedPrivileges>
    </security>
  </trustInfo>
</assembly>`;
    const wrongTrustNsManifest = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v1">
    <security>
      <requestedPrivileges xmlns="urn:schemas-microsoft-com:asm.v3">
        <requestedExecutionLevel level="asInvoker" uiAccess="false"/>
      </requestedPrivileges>
    </security>
  </trustInfo>
</assembly>`;
    const emptyRootNsManifest = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly manifestVersion="1.0">
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security>
      <requestedPrivileges>
        <requestedExecutionLevel level="asInvoker" uiAccess="false"/>
      </requestedPrivileges>
    </security>
  </trustInfo>
</assembly>`;
    const validAsmV2V3AdminManifest = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v2">
    <security>
      <requestedPrivileges xmlns="urn:schemas-microsoft-com:asm.v3">
        <requestedExecutionLevel level="requireAdministrator" uiAccess="false"/>
      </requestedPrivileges>
    </security>
  </trustInfo>
</assembly>`;

    const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
    const psScript = `
$ErrorActionPreference = 'Stop'
$parseErrors = $null
$tokens = $null
[void][System.Management.Automation.Language.Parser]::ParseFile('${psPath.replace(/'/g, "''")}', [ref]$tokens, [ref]$parseErrors)
if ($parseErrors -and $parseErrors.Count -gt 0) {
  throw ('PowerShell parse errors: ' + ($parseErrors | ForEach-Object { $_.Message } | Out-String))
}
${fnDefs}
$decoyXml = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(decoyAdminManifest)}'))
$wsXml = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(validWhitespaceManifest)}'))
$caseXml = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(wrongCaseManifest)}'))
$missingXml = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(missingNodeManifest)}'))
$dupXml = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(duplicateNodeManifest)}'))
$emptyExecNsXml = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(emptyNsExecLevelManifest)}'))
$emptyPrivNsXml = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(emptyNsPrivManifest)}'))
$wrongTrustNsXml = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(wrongTrustNsManifest)}'))
$emptyRootNsXml = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(emptyRootNsManifest)}'))
$v2v3AdminXml = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(validAsmV2V3AdminManifest)}'))

function Expect-Throws([scriptblock]$Action, [string]$Label) {
  $threw = $false
  try { & $Action } catch { $threw = $true }
  if (-not $threw) { throw "Expected failure for: $Label" }
}

Expect-Throws { Assert-ManifestExecutionLevel -ManifestXml $decoyXml -ExpectedLevel 'asInvoker' } 'decoy asInvoker with actual requireAdministrator'
Expect-Throws { Assert-ManifestExecutionLevel -ManifestXml $caseXml -ExpectedLevel 'asInvoker' } 'wrong casing asinvoker'
Expect-Throws { Assert-ManifestExecutionLevel -ManifestXml $missingXml -ExpectedLevel 'asInvoker' } 'missing requestedExecutionLevel node'
Expect-Throws { Assert-ManifestExecutionLevel -ManifestXml $dupXml -ExpectedLevel 'asInvoker' } 'duplicate requestedExecutionLevel node'
Expect-Throws { Assert-ManifestExecutionLevel -ManifestXml $emptyExecNsXml -ExpectedLevel 'asInvoker' } 'empty xmlns on requestedExecutionLevel'
Expect-Throws { Assert-ManifestExecutionLevel -ManifestXml $emptyPrivNsXml -ExpectedLevel 'asInvoker' } 'empty xmlns on requestedPrivileges'
Expect-Throws { Assert-ManifestExecutionLevel -ManifestXml $wrongTrustNsXml -ExpectedLevel 'asInvoker' } 'asm.v1 xmlns on trustInfo'
Expect-Throws { Assert-ManifestExecutionLevel -ManifestXml $emptyRootNsXml -ExpectedLevel 'asInvoker' } 'missing asm.v1 xmlns on assembly'

Assert-ManifestExecutionLevel -ManifestXml $wsXml -ExpectedLevel 'asInvoker'
Assert-ManifestExecutionLevel -ManifestXml $decoyXml -ExpectedLevel 'requireAdministrator'
Assert-ManifestExecutionLevel -ManifestXml $v2v3AdminXml -ExpectedLevel 'requireAdministrator'

$outPath = '${outManifest.replace(/'/g, "''")}'
Set-ManifestExecutionLevel -ManifestXml $decoyXml -TargetLevel 'asInvoker' -OutPath $outPath
$rewritten = Get-Content -LiteralPath $outPath -Raw
Assert-ManifestExecutionLevel -ManifestXml $rewritten -ExpectedLevel 'asInvoker'
$rewrittenDoc = Parse-ManifestXmlDocument -ManifestXml $rewritten
$node = (Resolve-ManifestExecutionLevelNode -Document $rewrittenDoc).Node
if ($node.GetAttribute('uiAccess') -cne 'false') { throw 'uiAccess lost' }
if ($rewritten -notmatch '8e0f7a12-bfb3-4fe8-b9a5-48fd50a15a9a') { throw 'supportedOS lost' }

Set-ManifestExecutionLevel -ManifestXml $v2v3AdminXml -TargetLevel 'asInvoker' -OutPath $outPath
$rewrittenV2V3 = Get-Content -LiteralPath $outPath -Raw
Assert-ManifestExecutionLevel -ManifestXml $rewrittenV2V3 -ExpectedLevel 'asInvoker'
Write-Output 'PS_MANIFEST_OK'
`;
    const run = runPowerShell(pwshBin!, psScript);
    expect(run.status, `stderr: ${run.stderr}`).toBe(0);
    expect(run.stdout).toContain('PS_MANIFEST_OK');
  });

  it('strips existing Authenticode signature before mt.exe on Manifest write path while keeping -VerifyOnly read-only and unsigned dev PEs working', () => {
    const psRaw = readFileSync('scripts/windows-sign-release-artifact.ps1', 'utf8');
    const buildPcAppRaw = readFileSync('scripts/build-pc-app.mjs', 'utf8');

    const manifestStart = psRaw.indexOf("if ($Mode -eq 'Manifest') {");
    const removeStart = psRaw.indexOf("if ($Mode -eq 'Remove') {");
    expect(manifestStart).toBeGreaterThan(-1);
    expect(removeStart).toBeGreaterThan(manifestStart);
    const manifestBlock = psRaw.slice(manifestStart, removeStart);

    const verifyOnlyIdx = manifestBlock.indexOf('if ($VerifyOnly)');
    const stripIdx = manifestBlock.indexOf('Remove-ArtifactAuthenticodeSignature -ResolvedArtifact $ResolvedArtifact -IfSigned');
    const mtWriteIdx = manifestBlock.indexOf('-outputresource:"$ResolvedArtifact;#1"');
    expect(verifyOnlyIdx).toBeGreaterThan(-1);
    expect(stripIdx).toBeGreaterThan(verifyOnlyIdx);
    expect(mtWriteIdx).toBeGreaterThan(stripIdx);

    expect(psRaw).toContain('function Remove-ArtifactAuthenticodeSignature');
    expect(psRaw).toContain('$ExistingSignature.Status -eq [System.Management.Automation.SignatureStatus]::NotSigned');
    expect(psRaw).toContain('$null -eq $ExistingSignature.SignerCertificate');
    expect(psRaw).toContain('& $SignTool remove /s $ResolvedArtifact');
    expect(buildPcAppRaw).toContain('signtool remove /s');
    expect(buildPcAppRaw).not.toContain('Rewriting via mt.exe\n      // also drops any stale Authenticode signature');
  });

  it.skipIf(!pwshBin)('Remove-ArtifactAuthenticodeSignature skips unsigned PEs under -IfSigned and strips signed PEs before verification', () => {
    const psRaw = readFileSync('scripts/windows-sign-release-artifact.ps1', 'utf8');
    const fnStart = psRaw.indexOf('function Remove-ArtifactAuthenticodeSignature {');
    const fnEnd = psRaw.indexOf('function Read-ManifestFile {');
    expect(fnStart).toBeGreaterThan(-1);
    expect(fnEnd).toBeGreaterThan(fnStart);
    const removeFnDef = psRaw.slice(fnStart, fnEnd);

    const work = makeTempDir();
    const mockSigntool = join(work, 'mock-signtool.ps1');
    writeFileSync(
      mockSigntool,
      `param([Parameter(ValueFromRemainingArguments = $true)][string[]]$ArgsRest)
$env:MOCK_SIGNTOOL_ARGS = ($ArgsRest -join ' ')
if ($env:MOCK_SIGNTOOL_FAIL -eq '1') { exit 1 }
exit 0
`,
      'utf8',
    );
    const mockPathPs = mockSigntool.replace(/'/g, "''");

    const psTest = `
$ErrorActionPreference = 'Stop'
${removeFnDef}

$script:FakeStatus = [System.Management.Automation.SignatureStatus]::NotSigned
$script:FakeCert = $null
$script:SignToolCalls = 0
function Get-AuthenticodeSignature {
  param([string]$LiteralPath)
  if ($script:SignToolCalls -gt 0 -and $env:MOCK_SIGNTOOL_CLEAR -eq '1') {
    return [pscustomobject]@{ Status = [System.Management.Automation.SignatureStatus]::NotSigned; SignerCertificate = $null }
  }
  return [pscustomobject]@{ Status = $script:FakeStatus; SignerCertificate = $script:FakeCert }
}
function Resolve-WindowsSdkTool {
  param([string]$ToolName)
  $script:SignToolCalls += 1
  return '${mockPathPs}'
}

# 1. Unsigned PE with -IfSigned skips signtool remove /s completely.
Remove-ArtifactAuthenticodeSignature -ResolvedArtifact 'C:\\unsigned.exe' -IfSigned
if ($script:SignToolCalls -ne 0) { throw "Expected 0 signtool calls for NotSigned, got $script:SignToolCalls" }

# 2. Signed PE with -IfSigned runs signtool remove /s and confirms NotSigned.
$script:FakeStatus = [System.Management.Automation.SignatureStatus]::Valid
$script:FakeCert = [pscustomobject]@{ RawData = [byte[]]@(1, 2, 3) }
$env:MOCK_SIGNTOOL_CLEAR = '1'
$env:MOCK_SIGNTOOL_FAIL = '0'
Remove-ArtifactAuthenticodeSignature -ResolvedArtifact 'C:\\signed.exe' -IfSigned
if ($script:SignToolCalls -ne 1) { throw "Expected 1 signtool call for signed PE, got $script:SignToolCalls" }
if ($env:MOCK_SIGNTOOL_ARGS -cne 'remove /s C:\\signed.exe') { throw "Unexpected signtool args: $env:MOCK_SIGNTOOL_ARGS" }

# 3. Signed PE where signature remains fails closed.
$env:MOCK_SIGNTOOL_CLEAR = '0'
$failedIncomplete = $false
try {
  Remove-ArtifactAuthenticodeSignature -ResolvedArtifact 'C:\\signed.exe' -IfSigned
} catch {
  $failedIncomplete = $_.Exception.Message -match 'incomplete'
}
if (-not $failedIncomplete) { throw 'Expected fail-closed error when signature remains' }

# 4. Non-zero signtool exit fails closed.
$env:MOCK_SIGNTOOL_FAIL = '1'
$failedExit = $false
try {
  Remove-ArtifactAuthenticodeSignature -ResolvedArtifact 'C:\\signed.exe' -IfSigned
} catch {
  $failedExit = $_.Exception.Message -match 'removal failed'
}
if (-not $failedExit) { throw 'Expected fail-closed error when signtool remove exits non-zero' }
Write-Output 'REMOVE_HELPER_OK'
`;
    const run = runPowerShell(pwshBin!, psTest);
    expect(run.status, `stderr: ${run.stderr}`).toBe(0);
    expect(run.stdout).toContain('REMOVE_HELPER_OK');
  });

  it('wires build-pc-app.yml shell-only triggers, R2 publish --delete, explicit job timeouts, and CLI parsing', () => {
    const raw = readFileSync('.github/workflows/build-pc-app.yml', 'utf8');
    expect(raw).not.toContain('IMCODES_REQUIRE_COMPUTER_USE_HELPER');
    expect(raw).toContain('scripts/pc-app-shell-hash.mjs');
    expect(raw).toContain('scripts/build-macos-bundled-tmux.mjs');
    expect(raw).toContain('scripts/build-pc-app.mjs');
    expect(raw).toContain('scripts/macos-release-signing.mjs cleanup');
    expect(raw).toContain('--delete');
    expect(raw).toContain('--cache-control "no-cache, max-age=0, must-revalidate"');
    expect(raw).toContain('dev/pc-app');
    expect(raw).toContain('https://dl.im.codes/dev/pc-app');
    expect(raw).toContain('https://dl.im.codes/pc-app');
    expect(raw).toContain('IMCODES_PC_APP_UPDATE_URL');

    const parsed = parseYaml(raw) as {
      on: {
        workflow_dispatch?: { inputs?: { build_version?: { required?: boolean; type?: string } } };
        workflow_run?: { workflows?: string[]; types?: string[]; branches?: string[] };
        push?: { branches?: string[]; tags?: string[]; paths?: string[] };
      };
      jobs: Record<string, {
        if?: string;
        'timeout-minutes'?: number;
        'runs-on'?: string;
        needs?: string | string[];
        outputs?: Record<string, string>;
        steps?: Array<{ name?: string; uses?: string; with?: Record<string, string>; run?: string; env?: Record<string, string> }>;
      }>;
    };
    expect(parsed.on.workflow_dispatch?.inputs?.build_version?.required).toBe(false);
    expect(parsed.on.workflow_run).toEqual({
      workflows: ['CI'],
      types: ['completed'],
      branches: ['master', 'dev'],
    });
    expect(parsed.on.push?.branches).toBeUndefined();
    expect(parsed.on.push?.tags).toEqual(['pc-app-v*']);

    expect(Object.keys(parsed.jobs).sort()).toEqual(['build-macos', 'build-windows', 'check-shell', 'publish-r2']);
    expect(parsed.jobs['check-shell']['runs-on']).toBe('ubuntu-latest');
    expect(parsed.jobs['check-shell'].if).toContain("github.event.workflow_run.conclusion == 'success'");
    expect(parsed.jobs['check-shell'].if).toContain("github.event.workflow_run.event == 'push' || github.event.workflow_run.event == 'workflow_dispatch'");
    expect(parsed.jobs['check-shell'].if).toContain('github.event.workflow_run.head_repository.id == github.repository_id');
    // Evaluate the exact workflow_run security gate across all 4 jobs (PR fork/same-repo PR/wrong branch/failure blocked).
    const evalWorkflowRunGate = (
      ifExpr: string | undefined,
      ctx: {
        eventName: string;
        conclusion?: string;
        upstreamEvent?: string;
        headBranch?: string;
        headRepoId?: number;
        repoId?: number;
        shouldBuild?: string;
      },
    ): boolean => {
      expect(ifExpr).toBeTruthy();
      const expr = String(ifExpr)
        .replace(/^\$\{\{\s*|\s*\}\}$/gu, '')
        .replace(/github\.event_name/gu, JSON.stringify(ctx.eventName))
        .replace(/github\.event\.workflow_run\.conclusion/gu, JSON.stringify(ctx.conclusion ?? ''))
        .replace(/github\.event\.workflow_run\.event/gu, JSON.stringify(ctx.upstreamEvent ?? ''))
        .replace(/github\.event\.workflow_run\.head_branch/gu, JSON.stringify(ctx.headBranch ?? ''))
        .replace(/github\.event\.workflow_run\.head_repository\.id/gu, String(ctx.headRepoId ?? 0))
        .replace(/github\.repository_id/gu, String(ctx.repoId ?? 100))
        .replace(/needs\.check-shell\.outputs\.should_build/gu, JSON.stringify(ctx.shouldBuild ?? 'true'));
      return Boolean(Function(`"use strict"; return (${expr});`)());
    };
    for (const jobName of ['check-shell', 'build-macos', 'build-windows', 'publish-r2'] as const) {
      const gate = parsed.jobs[jobName].if;
      // Fork PR naming its branch "dev" or "master" MUST be blocked
      expect(evalWorkflowRunGate(gate, {
        eventName: 'workflow_run', conclusion: 'success', upstreamEvent: 'pull_request', headBranch: 'dev', headRepoId: 999, repoId: 100,
      }), `${jobName} must reject fork PR`).toBe(false);
      // Same-repo PR from a branch named "dev" MUST be blocked (pull_request does not publish R2 artifacts)
      expect(evalWorkflowRunGate(gate, {
        eventName: 'workflow_run', conclusion: 'success', upstreamEvent: 'pull_request', headBranch: 'dev', headRepoId: 100, repoId: 100,
      }), `${jobName} must reject same-repo pull_request`).toBe(false);
      // Failed CI push on dev MUST be blocked
      expect(evalWorkflowRunGate(gate, {
        eventName: 'workflow_run', conclusion: 'failure', upstreamEvent: 'push', headBranch: 'dev', headRepoId: 100, repoId: 100,
      }), `${jobName} must reject failed CI`).toBe(false);
      // Non-release branch (e.g. repro/x) MUST be blocked
      expect(evalWorkflowRunGate(gate, {
        eventName: 'workflow_run', conclusion: 'success', upstreamEvent: 'push', headBranch: 'repro/x', headRepoId: 100, repoId: 100,
      }), `${jobName} must reject non-release branch`).toBe(false);
      // Legitimate push & workflow_dispatch on dev/master from same repo pass
      for (const upstreamEvent of ['push', 'workflow_dispatch'] as const) {
        for (const headBranch of ['dev', 'master'] as const) {
          expect(evalWorkflowRunGate(gate, {
            eventName: 'workflow_run', conclusion: 'success', upstreamEvent, headBranch, headRepoId: 100, repoId: 100,
          }), `${jobName} should allow ${upstreamEvent} on ${headBranch}`).toBe(true);
        }
      }
      // Direct workflow_dispatch and pc-app-v* tag pushes pass
      expect(evalWorkflowRunGate(gate, { eventName: 'workflow_dispatch' })).toBe(true);
      expect(evalWorkflowRunGate(gate, { eventName: 'push' })).toBe(true);
    }
    expect(parsed.jobs['check-shell']['timeout-minutes']).toBeGreaterThan(0);
    expect(parsed.jobs['check-shell'].outputs).toMatchObject({
      channel: '${{ steps.check.outputs.channel }}',
      r2_subpath: '${{ steps.check.outputs.r2_subpath }}',
      update_url: '${{ steps.check.outputs.update_url }}',
      bundled_artifacts_sha256: '${{ steps.check.outputs.bundled_artifacts_sha256 }}',
      target_sha: '${{ steps.check.outputs.target_sha }}',
    });
    for (const jobName of ['check-shell', 'build-macos', 'build-windows'] as const) {
      const checkoutStep = parsed.jobs[jobName].steps?.find((s) => s.uses?.startsWith('actions/checkout@'));
      expect(checkoutStep?.with?.ref, `${jobName} checkout ref`).toBe(
        "${{ github.event_name == 'workflow_run' && github.event.workflow_run.head_sha || github.sha }}",
      );
    }
    const checkStep = parsed.jobs['check-shell'].steps?.find((s) => s.name === 'Compute shell hash and resolve build decision');
    expect(checkStep?.run).toContain('--release-manifest-url');
    expect(checkStep?.run).toContain('--write-manifest');
    expect(checkStep?.run).toContain('github.event.workflow_run.head_branch');
    expect(checkStep?.run).toContain('github.event.workflow_run.head_sha');
    for (const jobName of ['build-macos', 'build-windows'] as const) {
      const steps = parsed.jobs[jobName].steps ?? [];
      expect(steps.some((s) => s.name === 'Download release artifacts manifest snapshot')).toBe(true);
      const edgeStep = steps.find((s) => s.name?.includes('controlled-node edge'));
      const rtStep = steps.find((s) => s.name?.includes('daemon-runtime bundle'));
      const verifyStep = steps.find((s) => s.name?.includes('bundle manifest hashes'));
      expect(edgeStep?.run).toContain('--manifest-file');
      expect(rtStep?.run).toContain('--manifest-file');
      expect(verifyStep?.run).toContain('EDGE_BUNDLED_SHA256');
      expect(verifyStep?.run).toContain('RUNTIME_BUNDLED_SHA256');
    }
    const macBuildStep = parsed.jobs['build-macos'].steps?.find((s) => s.name?.includes('package macOS'));
    expect(macBuildStep?.env?.IMCODES_PC_APP_UPDATE_URL).toBe('${{ needs.check-shell.outputs.update_url }}');
    expect(macBuildStep?.run).toContain('--require-mlx');
    const winBuildStep = parsed.jobs['build-windows'].steps?.find((s) => s.name?.includes('Windows PC App .exe'));
    expect(winBuildStep?.env?.IMCODES_PC_APP_UPDATE_URL).toBe('${{ needs.check-shell.outputs.update_url }}');
    expect(String(parsed.jobs['build-macos']['runs-on'])).toContain('fromJSON(\'["self-hosted","macOS","ARM64","m3"]\')');
    expect(String(parsed.jobs['build-macos']['runs-on'])).toContain('fromJSON(\'["self-hosted","macOS","ARM64","mini"]\')');
    expect(String(parsed.jobs['build-macos']['runs-on'])).toContain('macos-26');
    expect(parsed.jobs['build-macos'].steps?.some((s) => s.run?.includes('xcodebuild -version'))).toBe(true);
    expect(parsed.jobs['build-macos'].steps?.some((s) => s.run?.includes('xcodebuild -downloadComponent MetalToolchain'))).toBe(true);
    expect(parsed.jobs['build-macos']['timeout-minutes']).toBeGreaterThan(0);
    expect(parsed.jobs['build-windows']['runs-on']).toBe('windows-2022');
    expect(parsed.jobs['build-windows']['timeout-minutes']).toBeGreaterThan(0);
    expect(parsed.jobs['publish-r2']['runs-on']).toBe('ubuntu-latest');
    expect(parsed.jobs['publish-r2']['timeout-minutes']).toBeGreaterThan(0);
    expect(parsed.jobs['publish-r2'].needs).toEqual(['check-shell', 'build-macos', 'build-windows']);
    expect(raw).toContain('latest-mac.yml');
    expect(raw).toContain('latest.yml');
    expect(raw).toContain('*.blockmap');
    expect(raw).toContain('*.zip');
    expect(raw).toContain('shell-meta.json');

    const publishStep = parsed.jobs['publish-r2'].steps?.find((s) => s.name === 'Generate shell-meta.json and sync latest PC App release to R2');
    expect(publishStep?.env?.R2_SUBPATH).toBe('${{ needs.check-shell.outputs.r2_subpath }}');
    expect(publishStep?.env?.PC_APP_CHECK_BUNDLED_SHA256).toBe('${{ needs.check-shell.outputs.bundled_artifacts_sha256 }}');
    expect(publishStep?.env?.PC_APP_MACOS_BUNDLED_SHA256).toBe('${{ needs.build-macos.outputs.bundled_artifacts_sha256 }}');
    expect(publishStep?.env?.PC_APP_WINDOWS_BUNDLED_SHA256).toBe('${{ needs.build-windows.outputs.bundled_artifacts_sha256 }}');
    expect(publishStep?.env?.PC_APP_COMMIT).toBe('${{ needs.check-shell.outputs.target_sha }}');
    expect(publishStep?.run).toContain('bundledArtifactsSha256');
    expect(publishStep?.run).toContain('AWS_REQUEST_CHECKSUM_CALCULATION="when_required"');
    expect(publishStep?.run).toContain('AWS_RESPONSE_CHECKSUM_VALIDATION="when_required"');
    expect(publishStep?.run).toContain('aws configure set default.s3.multipart_threshold 100MB');
    expect(publishStep?.run).toContain('aws configure set default.s3.multipart_chunksize 64MB');
    expect(publishStep?.run).toContain('aws configure set default.s3.max_concurrent_requests 4');
    expect(publishStep?.run).toContain('for attempt in 1 2 3');

    const r2Dir = makeTempDir('imcodes-pc-app-r2-');
    const binDir = join(r2Dir, 'bin');
    const awsLog = join(r2Dir, 'aws.log');
    const stateFile = join(r2Dir, 'attempts');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(join(r2Dir, 'dist-pc-app-r2'), { recursive: true });
    writeFileSync(join(r2Dir, 'dist-pc-app-r2', 'latest-mac.yml'), 'version: 0.1.0\n');
    writeFileSync(join(r2Dir, 'dist-pc-app-r2', 'latest.yml'), 'version: 0.1.0\n');
    writeFileSync(
      join(binDir, 'aws'),
      `#!/usr/bin/env bash
echo "$*" >> "${awsLog}"
if [ "$1" = "configure" ]; then
  exit 0
fi
if [ "$AWS_REQUEST_CHECKSUM_CALCULATION" != "when_required" ] || [ "$AWS_RESPONSE_CHECKSUM_VALIDATION" != "when_required" ]; then
  echo "missing checksum env vars" >&2
  exit 99
fi
count=0
if [ -f "${stateFile}" ]; then
  count=$(cat "${stateFile}")
fi
count=$((count + 1))
printf '%s' "$count" > "${stateFile}"
if [ "$count" -le "\${FAIL_UNTIL_ATTEMPT:-99}" ]; then
  echo "An error occurred (InvalidPart) when calling the CompleteMultipartUpload operation" >&2
  exit 255
fi
exit 0
`,
      { mode: 0o755 },
    );

    const sampleBundledSha = 'd'.repeat(64);
    const r2Env = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      R2_ACCOUNT_ID: 'acct123',
      R2_BUCKET: 'bucket123',
      R2_ACCESS_KEY_ID: 'key123',
      R2_SECRET_ACCESS_KEY: 'secret123',
      R2_PREFIX: '',
      PC_APP_VERSION: '0.1.0',
      PC_APP_SHELL_SHA256: 'abc',
      PC_APP_CHECK_BUNDLED_SHA256: sampleBundledSha,
      PC_APP_MACOS_BUNDLED_SHA256: sampleBundledSha,
      PC_APP_WINDOWS_BUNDLED_SHA256: sampleBundledSha,
      PC_APP_COMMIT: 'deadbeef',
      R2_SYNC_RETRY_DELAY_SECONDS: '0',
    };
    // Counterexample: mismatched macOS vs Windows manifest hashes fail closed before publishing
    const mismatchArchRes = spawnSync('bash', ['-c', publishStep!.run!], {
      cwd: r2Dir,
      encoding: 'utf8',
      env: { ...r2Env, PC_APP_WINDOWS_BUNDLED_SHA256: 'e'.repeat(64), FAIL_UNTIL_ATTEMPT: '0' },
    });
    expect(mismatchArchRes.status).not.toBe(0);
    expect(mismatchArchRes.stderr).toContain('different manifests');

    // Counterexample: check-shell snapshot drift fails closed before publishing
    const driftCheckRes = spawnSync('bash', ['-c', publishStep!.run!], {
      cwd: r2Dir,
      encoding: 'utf8',
      env: { ...r2Env, PC_APP_CHECK_BUNDLED_SHA256: 'f'.repeat(64), FAIL_UNTIL_ATTEMPT: '0' },
    });
    expect(driftCheckRes.status).not.toBe(0);
    expect(driftCheckRes.stderr).toContain('drifted from check-shell snapshot');

    // Recovery case: when check-shell failed open (PC_APP_CHECK_BUNDLED_SHA256=""), consistent macOS/Windows builds still publish and populate bundledArtifactsSha256
    const recoveryCheckEnv = { ...r2Env, PC_APP_CHECK_BUNDLED_SHA256: '' };
    const recoveryCheckRes = spawnSync('bash', ['-c', publishStep!.run!], {
      cwd: r2Dir,
      encoding: 'utf8',
      env: { ...recoveryCheckEnv, FAIL_UNTIL_ATTEMPT: '0' },
    });
    expect(recoveryCheckRes.status, `recovery check-shell publish failed: ${recoveryCheckRes.stderr}`).toBe(0);
    expect(JSON.parse(readFileSync(join(r2Dir, 'dist-pc-app-r2', 'shell-meta.json'), 'utf8'))).toMatchObject({
      bundledArtifactsSha256: sampleBundledSha,
      commit: 'deadbeef',
    });

    writeFileSync(awsLog, '');
    rmSync(stateFile, { force: true });
    const recoverRes = spawnSync('bash', ['-c', publishStep!.run!], {
      cwd: r2Dir,
      encoding: 'utf8',
      env: { ...r2Env, FAIL_UNTIL_ATTEMPT: '1' },
    });
    expect(recoverRes.status, `pc-app R2 retry failed: ${recoverRes.stderr}`).toBe(0);
    const recoverLines = readFileSync(awsLog, 'utf8').trim().split('\n');
    expect(recoverLines).toContain('configure set default.s3.multipart_threshold 100MB');
    expect(recoverLines).toContain('configure set default.s3.multipart_chunksize 64MB');
    expect(recoverLines).toContain('configure set default.s3.max_concurrent_requests 4');
    expect(recoverLines.filter((l) => l.includes('s3 sync dist-pc-app-r2 s3://bucket123/pc-app --delete --cache-control no-cache, max-age=0, must-revalidate'))).toHaveLength(2);

    writeFileSync(awsLog, '');
    rmSync(stateFile, { force: true });
    const devRes = spawnSync('bash', ['-c', publishStep!.run!], {
      cwd: r2Dir,
      encoding: 'utf8',
      env: { ...r2Env, R2_SUBPATH: 'dev/pc-app', FAIL_UNTIL_ATTEMPT: '0' },
    });
    expect(devRes.status, `pc-app dev R2 publish failed: ${devRes.stderr}`).toBe(0);
    const devLines = readFileSync(awsLog, 'utf8').trim().split('\n');
    expect(devLines.filter((l) => l.includes('s3 sync dist-pc-app-r2 s3://bucket123/dev/pc-app --delete --cache-control no-cache, max-age=0, must-revalidate'))).toHaveLength(1);

    const badSubpathRes = spawnSync('bash', ['-c', publishStep!.run!], {
      cwd: r2Dir,
      encoding: 'utf8',
      env: { ...r2Env, R2_SUBPATH: 'arbitrary/path', FAIL_UNTIL_ATTEMPT: '0' },
    });
    expect(badSubpathRes.status).not.toBe(0);

    writeFileSync(awsLog, '');
    rmSync(stateFile, { force: true });
    const failRes = spawnSync('bash', ['-c', publishStep!.run!], {
      cwd: r2Dir,
      encoding: 'utf8',
      env: { ...r2Env, FAIL_UNTIL_ATTEMPT: '99' },
    });
    expect(failRes.status).not.toBe(0);
    const failLines = readFileSync(awsLog, 'utf8').trim().split('\n');
    expect(failLines.filter((l) => l.includes('s3 sync dist-pc-app-r2 s3://bucket123/pc-app --delete'))).toHaveLength(3);

    const parsedArgs = parseBuildPcAppArgs([
      '--platform', 'darwin',
      '--arch', 'universal',
      '--version', '0.1.0',
      '--require-notarize',
      '--require-mlx',
    ]);
    expect(parsedArgs.platform).toBe('darwin');
    expect(parsedArgs.arch).toBe('universal');
    expect(parsedArgs.requireSign).toBe(true);
    expect(parsedArgs.requireNotarize).toBe(true);
    expect(parsedArgs.requireMlx).toBe(true);
    expect(parseBuildPcAppArgs(['--platform', 'darwin']).requireMlx).toBe(false);
    expect(resolveElectronBuilderMacAppPath('/tmp/release', 'arm64')).toBe('/tmp/release/mac-arm64/IM.codes.app');
    expect(resolveElectronBuilderMacAppPath('/tmp/release', 'x64')).toBe('/tmp/release/mac/IM.codes.app');
    expect(resolveElectronBuilderMacAppPath('/tmp/release', 'universal')).toBe('/tmp/release/mac-universal/IM.codes.app');
  });

  it('buildMacosSpeechMlxHelper and runBuildPcApp stage imcodes-speech-mlx + mlx.metallib into macOS app Resources and keep fallback when metallib is absent', async () => {
    const work = makeTempDir();
    const fakePkgDir = join(work, 'qwen3-asr');
    mkdirSync(fakePkgDir, { recursive: true });
    writeFileSync(join(fakePkgDir, 'Package.swift'), '// swift-tools-version: 5.9\n');

    const warnings: string[] = [];
    const fallbackCalls: Array<{ cmd: string; args: string[] }> = [];
    const builtNoMetallib = buildMacosSpeechMlxHelper({
      pkgDir: fakePkgDir,
      outDir: join(work, 'out-no-metallib'),
      arch: 'arm64',
      warnFn: (m) => warnings.push(m),
      execFn: vi.fn((cmd, args) => {
        fallbackCalls.push({ cmd, args });
        if (cmd === 'xcodebuild') {
          throw new Error('xcodebuild unavailable');
        }
        expect(cmd).toBe('swift');
        expect(args).toEqual(['build', '--package-path', fakePkgDir, '--arch', 'arm64', '-c', 'release']);
        const relDir = join(fakePkgDir, '.build', 'arm64-apple-macosx', 'release');
        mkdirSync(relDir, { recursive: true });
        writeFileSync(join(relDir, 'imcodes-speech-mlx'), '#!/bin/sh\necho "{}"\n', { mode: 0o755 });
        return '';
      }),
    });
    expect(fallbackCalls.map((c) => c.cmd)).toEqual(['xcodebuild', 'swift']);
    expect(builtNoMetallib?.binPath).toBe(join(work, 'out-no-metallib', 'imcodes-speech-mlx'));
    expect(builtNoMetallib?.metallibPath).toBeNull();
    expect(warnings.some((w) => w.includes('xcodebuild for Qwen3-ASR MLX failed'))).toBe(true);
    expect(warnings.some((w) => w.includes('MetalToolchain'))).toBe(true);

    const x64Exec = vi.fn();
    expect(buildMacosSpeechMlxHelper({ pkgDir: fakePkgDir, outDir: join(work, 'out-x64'), arch: 'x64', execFn: x64Exec })).toBeNull();
    expect(x64Exec).not.toHaveBeenCalled();

    // Primary xcodebuild path: emits imcodes-speech-mlx and default.metallib under .build/xcode-dd/Build/Products/Release
    const outWithMetallib = join(work, 'out-with-metallib');
    const xcodeExec = vi.fn((cmd, args) => {
      expect(cmd).toBe('xcodebuild');
      expect(args).toEqual([
        '-scheme',
        'ImcodesSpeechMlx',
        '-configuration',
        'Release',
        '-destination',
        'platform=macOS,arch=arm64',
        '-derivedDataPath',
        join(fakePkgDir, '.build', 'xcode-dd'),
      ]);
      const releaseDir = join(fakePkgDir, '.build', 'xcode-dd', 'Build', 'Products', 'Release');
      const bundleResDir = join(releaseDir, 'mlx-swift_Cmlx.bundle', 'Contents', 'Resources');
      mkdirSync(bundleResDir, { recursive: true });
      writeFileSync(join(releaseDir, 'imcodes-speech-mlx'), '#!/bin/sh\necho "{}"\n', { mode: 0o755 });
      writeFileSync(join(bundleResDir, 'default.metallib'), 'METALLIB');
      return '';
    });
    const builtFull = buildMacosSpeechMlxHelper({
      pkgDir: fakePkgDir,
      outDir: outWithMetallib,
      arch: 'universal',
      execFn: xcodeExec,
    });
    expect(xcodeExec).toHaveBeenCalledTimes(1);
    expect(builtFull).toEqual({
      binPath: join(outWithMetallib, 'imcodes-speech-mlx'),
      metallibPath: join(outWithMetallib, 'mlx.metallib'),
    });
    expect(existsSync(builtFull!.binPath)).toBe(true);
    expect(existsSync(builtFull!.metallibPath!)).toBe(true);

    // Causal end-to-end runBuildPcApp: verify arm64 build builds/passes MLX helper + metallib into Resources
    expect(DEFAULT_SPEECH_MLX_PKG_DIR).toMatch(/apps\/pc-app\/native\/qwen3-asr$/);
    const macExe = join(work, 'imcodes-node-macos');
    writeFileSync(macExe, '#!/bin/sh\necho 0.1.0\n', { mode: 0o755 });
    const macSpeech = join(work, 'imcodes-speech');
    writeFileSync(macSpeech, '#!/bin/sh\necho "{}"\n', { mode: 0o755 });
    const tmuxDir = createTmuxFixture(join(work, 'tmux-src'));
    const stageDir = join(work, 'stage-mac');
    const releaseOutDir = join(work, 'release');
    const appPath = resolveElectronBuilderMacAppPath(releaseOutDir, 'arm64');

    const passedStageArgs: Array<Record<string, unknown>> = [];
    const buildReport = await runBuildPcApp(
      {
        platform: 'darwin',
        arch: 'arm64',
        version: '0.1.0',
        nodeExe: macExe,
        tmuxDir,
        outDir: releaseOutDir,
        stageDir,
        appPath,
        requireSign: false,
        requireNotarize: false,
        skipBuild: true,
        verifyOnly: false,
      },
      {
        platform: 'darwin',
        ensureBuiltNodeExeFn: () => macExe,
        ensureBuiltDaemonRuntimeFn: () => null,
        ensureBuiltBundledTmuxFn: async () => tmuxDir,
        buildMacosSpeechHelperFn: () => macSpeech,
        buildMacosVisionOcrHelperFn: () => undefined,
        buildMacosSpeechMlxHelperFn: () => builtFull,
        stagePcAppResourcesFn: (args: Record<string, unknown>) => {
          passedStageArgs.push(args);
          return stagePcAppResources(args as Parameters<typeof stagePcAppResources>[0]);
        },
        electronBuilderBuildFn: async ({ config }: { config: { mac: { extraResources: Array<{ from: string }> } } }) => {
          const fromDir = config.mac.extraResources[0]!.from;
          const resDir = join(appPath, 'Contents', 'Resources');
          mkdirSync(resDir, { recursive: true });
          cpSync(fromDir, resDir, { recursive: true });
          return [join(releaseOutDir, 'IM.codes-0.1.0-arm64.dmg')];
        },
        verifyPackagedMacosAppFn: (targetApp: string) =>
          verifyPackagedMacosApp(targetApp, {
            execFn: (cmd: string, args: string[]) => {
              if (cmd === '/usr/bin/lipo') return 'arm64 x86_64\n';
              if (cmd === '/usr/bin/otool') {
                return `${join(targetApp, 'Contents', 'Resources', 'bin', 'tmux')}:\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1356.0.0)\n`;
              }
              if (args.includes('--version')) return '0.1.0\n';
              return '';
            },
          }),
      },
    );

    expect(passedStageArgs).toHaveLength(1);
    expect(passedStageArgs[0]!.mlxSpeechBinPath).toBe(builtFull!.binPath);
    expect(passedStageArgs[0]!.mlxMetallibPath).toBe(builtFull!.metallibPath);

    const appResourcesDir = join(appPath, 'Contents', 'Resources');
    expect(existsSync(join(appResourcesDir, 'imcodes-speech-mlx'))).toBe(true);
    expect(existsSync(join(appResourcesDir, 'mlx.metallib'))).toBe(true);
    expect((buildReport.verification as { mlxSpeechPath?: string; mlxMetallibPresent?: boolean }).mlxSpeechPath).toBe(
      join(appResourcesDir, 'imcodes-speech-mlx'),
    );
    expect((buildReport.verification as { mlxMetallibPresent?: boolean }).mlxMetallibPresent).toBe(true);
  });

  it('buildMacosSpeechHelper ad-hoc signs imcodes-speech with codes.im.pc identifier and tolerates missing codesign', () => {
    const work = makeTempDir();
    const swiftSrc = join(work, 'imcodes-speech.swift');
    writeFileSync(swiftSrc, '// test swift helper\n', 'utf8');

    // 1. Single-arch signs output with -i codes.im.pc
    const singleCalls: Array<{ cmd: string; args: string[] }> = [];
    const singleOut = join(work, 'single', 'imcodes-speech');
    buildMacosSpeechHelper({
      srcPath: swiftSrc,
      outPath: singleOut,
      arch: 'arm64',
      execFn: (cmd: string, args: string[]) => {
        singleCalls.push({ cmd, args });
        if (cmd === 'swiftc') {
          writeFileSync(args[args.indexOf('-o') + 1]!, '#!/bin/sh\necho ok\n', { mode: 0o755 });
        }
        return Buffer.alloc(0);
      },
    });
    expect(singleCalls).toEqual([
      {
        cmd: 'swiftc',
        args: ['-O', '-target', 'arm64-apple-macosx12.0', '-framework', 'Cocoa', '-framework', 'CoreGraphics', '-framework', 'ApplicationServices', '-framework', 'IOKit', swiftSrc, '-o', singleOut],
      },
      {
        cmd: 'codesign',
        args: ['--force', '--sign', '-', '-i', 'codes.im.pc', singleOut],
      },
    ]);

    // 2. Universal arch creates fat binary with lipo and signs final output with -i codes.im.pc
    const uniCalls: Array<{ cmd: string; args: string[] }> = [];
    const uniOut = join(work, 'uni', 'imcodes-speech');
    buildMacosSpeechHelper({
      srcPath: swiftSrc,
      outPath: uniOut,
      arch: 'universal',
      execFn: (cmd: string, args: string[]) => {
        uniCalls.push({ cmd, args });
        if (cmd === 'swiftc') {
          writeFileSync(args[args.indexOf('-o') + 1]!, '#!/bin/sh\necho ok\n', { mode: 0o755 });
        } else if (cmd === 'lipo') {
          writeFileSync(args[args.indexOf('-output') + 1]!, '#!/bin/sh\necho ok\n', { mode: 0o755 });
        }
        return Buffer.alloc(0);
      },
    });
    expect(uniCalls.at(-1)).toEqual({
      cmd: 'codesign',
      args: ['--force', '--sign', '-', '-i', 'codes.im.pc', uniOut],
    });

    // 3. Soft-ignores only ENOENT when codesign binary is absent; non-ENOENT failures still throw
    const enoentOut = join(work, 'enoent', 'imcodes-speech');
    expect(() =>
      buildMacosSpeechHelper({
        srcPath: swiftSrc,
        outPath: enoentOut,
        arch: 'arm64',
        execFn: (cmd: string, args: string[]) => {
          if (cmd === 'swiftc') {
            writeFileSync(args[args.indexOf('-o') + 1]!, '#!/bin/sh\necho ok\n', { mode: 0o755 });
            return Buffer.alloc(0);
          }
          const err = new Error('spawn codesign ENOENT') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        },
      }),
    ).not.toThrow();

    expect(() =>
      buildMacosSpeechHelper({
        srcPath: swiftSrc,
        outPath: join(work, 'fail', 'imcodes-speech'),
        arch: 'arm64',
        execFn: (cmd: string, args: string[]) => {
          if (cmd === 'swiftc') {
            writeFileSync(args[args.indexOf('-o') + 1]!, '#!/bin/sh\necho ok\n', { mode: 0o755 });
            return Buffer.alloc(0);
          }
          throw new Error('codesign failed');
        },
      }),
    ).toThrow(/codesign failed/);
  });

  it('resealMacosAppSpeechHelper preserves codes.im.pc on ad-hoc .app bundles and skips Developer ID builds', () => {
    const work = makeTempDir();
    const appPath = join(work, 'IM.codes.app');
    const speechBin = join(appPath, 'Contents', 'Resources', 'imcodes-speech');
    mkdirSync(join(appPath, 'Contents', 'Resources'), { recursive: true });
    writeFileSync(speechBin, '#!/bin/sh\necho ok\n', { mode: 0o755 });

    const adHocCalls: Array<{ cmd: string; args: string[] }> = [];
    const resAdHoc = resealMacosAppSpeechHelper(appPath, {
      env: {},
      execFn: (cmd: string, args: string[]) => {
        adHocCalls.push({ cmd, args });
        return Buffer.alloc(0);
      },
    });
    expect(resAdHoc).toEqual({
      resealed: true,
      speechBin,
      identifier: 'codes.im.pc',
    });
    expect(adHocCalls).toEqual([
      {
        cmd: 'codesign',
        args: ['--force', '--sign', '-', '-i', 'codes.im.pc', speechBin],
      },
      {
        cmd: 'codesign',
        args: ['--force', '--sign', '-', appPath],
      },
    ]);

    const devIdCalls: Array<{ cmd: string; args: string[] }> = [];
    expect(
      resealMacosAppSpeechHelper(appPath, {
        env: { CSC_NAME: 'Developer ID Application: Example' },
        execFn: (cmd: string, args: string[]) => {
          devIdCalls.push({ cmd, args });
          return Buffer.alloc(0);
        },
      }),
    ).toEqual({ resealed: false, reason: 'developer_id_signing' });
    expect(
      resealMacosAppSpeechHelper(appPath, {
        env: { MACOS_CODESIGN_IDENTITY: 'Developer ID Application: Example' },
        execFn: (cmd: string, args: string[]) => {
          devIdCalls.push({ cmd, args });
          return Buffer.alloc(0);
        },
      }),
    ).toEqual({ resealed: false, reason: 'developer_id_signing' });
    expect(devIdCalls).toHaveLength(0);
  });

  it('includes dist/build-config.json in electron-builder files and invokes writeBuildConfigFn when skipBuild is false', async () => {
    const cfg = createPcAppElectronBuilderConfig({
      platform: 'darwin',
      version: '0.1.0',
      env: {},
    });
    expect(cfg.files).toContain('dist/build-config.json');

    const root = makeTempDir('imcodes-pc-build-cfg-run-');
    const macExe = join(root, 'imcodes-node');
    const tmuxDir = createTmuxFixture(join(root, 'tmux'));
    const macSpeech = join(root, 'imcodes-speech');
    const stageDir = join(root, 'stage');
    const releaseOutDir = join(root, 'release');
    const appPath = resolveElectronBuilderMacAppPath(releaseOutDir, 'arm64');
    writeFileSync(macExe, '#!/bin/sh\necho 0.1.0\n', { mode: 0o755 });
    writeFileSync(macSpeech, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const buildOrder: string[] = [];
    const execCalls: string[] = [];
    const writeConfigSpy = vi.fn(() => {
      buildOrder.push('writeBuildConfig');
      return { localeDefaultServers: [] };
    });
    const injectPreloadSpy = vi.fn(() => {
      buildOrder.push('injectPreload');
      return '';
    });
    const injectLocalAutoSpy = vi.fn(() => {
      buildOrder.push('injectLocalAutomation');
      return '';
    });
    const injectScreenCapSpy = vi.fn(() => {
      buildOrder.push('injectScreenCapture');
      return '';
    });

    await runBuildPcApp(
      {
        platform: 'darwin',
        arch: 'arm64',
        version: '0.1.0',
        outDir: releaseOutDir,
        stageDir,
        appPath,
        requireSign: false,
        requireNotarize: false,
        skipBuild: false,
        verifyOnly: false,
      },
      {
        platform: 'darwin',
        execFn: (cmd: string, args: string[] = []) => {
          execCalls.push(cmd);
          if (cmd.includes('tsc')) {
            buildOrder.push('tsc');
          }
          if (cmd === '/usr/bin/ditto') {
            cpSync(args[0]!, args[1]!, { recursive: true });
          } else if (cmd === '/usr/bin/pkgbuild' && args[0] === '--analyze') {
            writeFileSync(args[3]!, '<plist><array/></plist>');
          } else if (cmd === '/usr/bin/pkgbuild' || cmd === '/usr/bin/productbuild') {
            writeFileSync(args[args.length - 1]!, 'mock-pkg');
          }
          return Buffer.alloc(0);
        },
        writeBuildConfigFn: writeConfigSpy,
        injectPreloadGlobalVoiceChannelsFn: injectPreloadSpy,
        injectPreloadLocalAutomationChannelsFn: injectLocalAutoSpy,
        injectPreloadScreenCaptureChannelsFn: injectScreenCapSpy,
        ensureBuiltNodeExeFn: () => macExe,
        ensureBuiltDaemonRuntimeFn: () => null,
        ensureBuiltBundledTmuxFn: async () => tmuxDir,
        buildMacosSpeechHelperFn: () => macSpeech,
        buildMacosVisionOcrHelperFn: () => undefined,
        buildMacosSpeechMlxHelperFn: () => null,
        electronBuilderBuildFn: async ({ config }: { config: { mac: { extraResources: Array<{ from: string }> } } }) => {
          const fromDir = config.mac.extraResources[0]!.from;
          const resDir = join(appPath, 'Contents', 'Resources');
          mkdirSync(resDir, { recursive: true });
          cpSync(fromDir, resDir, { recursive: true });
          return [join(releaseOutDir, 'IM.codes-0.1.0-arm64.dmg')];
        },
        verifyPackagedMacosAppFn: (targetApp: string) =>
          verifyPackagedMacosApp(targetApp, {
            execFn: (cmd: string, args: string[]) => {
              if (cmd === '/usr/bin/lipo') return 'arm64 x86_64\n';
              if (cmd === '/usr/bin/otool') {
                return `${join(targetApp, 'Contents', 'Resources', 'bin', 'tmux')}:\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1356.0.0)\n`;
              }
              if (args.includes('--version')) return '0.1.0\n';
              return '';
            },
          }),
      },
    );

    expect(execCalls.length).toBeGreaterThanOrEqual(1);
    expect(writeConfigSpy).toHaveBeenCalledTimes(1);
    expect(injectPreloadSpy).toHaveBeenCalledTimes(1);
    expect(injectPreloadSpy).toHaveBeenCalledWith({
      preloadJsPath: expect.stringMatching(/apps\/pc-app\/dist\/src\/preload\.cjs$/),
      jsonPath: expect.stringMatching(/apps\/pc-app\/dist\/src\/shared-pc-voice-global\.json$/),
    });
    expect(injectLocalAutoSpy).toHaveBeenCalledTimes(1);
    expect(injectLocalAutoSpy).toHaveBeenCalledWith({
      preloadJsPath: expect.stringMatching(/apps\/pc-app\/dist\/src\/preload\.cjs$/),
      jsonPath: expect.stringMatching(/apps\/pc-app\/dist\/src\/shared-local-automation\.json$/),
    });
    expect(injectScreenCapSpy).toHaveBeenCalledTimes(1);
    expect(injectScreenCapSpy).toHaveBeenCalledWith({
      preloadJsPath: expect.stringMatching(/apps\/pc-app\/dist\/src\/preload\.cjs$/),
      jsonPath: expect.stringMatching(/apps\/pc-app\/dist\/src\/shared-pc-screen-capture\.json$/),
    });
    expect(buildOrder).toEqual(['writeBuildConfig', 'tsc', 'injectPreload', 'injectLocalAutomation', 'injectScreenCapture']);

    // Optional local automation and vision OCR binaries are only included when explicitly enabled/staged.
    const cfgWithoutOpt = createPcAppElectronBuilderConfig({
      platform: 'darwin',
      version: '0.1.0',
      includeLocalAutomation: false,
      includeVisionOcr: false,
      env: {},
    });
    expect(cfgWithoutOpt.mac.binaries).not.toContain('Contents/Resources/imcodes-local-automation');
    expect(cfgWithoutOpt.mac.binaries).not.toContain('Contents/Resources/imcodes-vision-ocr');
    const cfgWithOpt = createPcAppElectronBuilderConfig({
      platform: 'darwin',
      version: '0.1.0',
      includeLocalAutomation: true,
      includeVisionOcr: true,
      env: {},
    });
    expect(cfgWithOpt.mac.binaries).toContain('Contents/Resources/imcodes-local-automation');
    expect(cfgWithOpt.mac.binaries).toContain('Contents/Resources/imcodes-vision-ocr');
  });

  it('configures universal x64ArchFiles and conditional nested signing for imcodes-speech-mlx', async () => {
    const work = makeTempDir('imcodes-pc-mlx-cfg-');
    const stageWithoutMlx = join(work, 'stage-no-mlx');
    mkdirSync(stageWithoutMlx, { recursive: true });
    const cfgWithoutMlx = createPcAppElectronBuilderConfig({
      platform: 'darwin',
      macArch: 'universal',
      macStageDir: stageWithoutMlx,
      version: '0.1.8',
      env: {},
    });
    expect(cfgWithoutMlx.mac.x64ArchFiles).toBe(PC_APP_MAC_MLX_BINARY);
    expect(cfgWithoutMlx.mac.binaries).toEqual([...PC_APP_MAC_NESTED_BINARIES]);
    expect(cfgWithoutMlx.mac.binaries).not.toContain(PC_APP_MAC_MLX_BINARY);

    const stageWithMlx = join(work, 'stage-with-mlx');
    mkdirSync(stageWithMlx, { recursive: true });
    writeFileSync(join(stageWithMlx, 'imcodes-speech-mlx'), '#!/bin/sh\necho ok\n', { mode: 0o755 });
    const cfgWithMlx = createPcAppElectronBuilderConfig({
      platform: 'darwin',
      macArch: 'universal',
      macStageDir: stageWithMlx,
      version: '0.1.8',
      env: {},
    });
    expect(cfgWithMlx.mac.x64ArchFiles).toBe(PC_APP_MAC_MLX_BINARY);
    expect(cfgWithMlx.mac.binaries).toEqual([...PC_APP_MAC_NESTED_BINARIES, PC_APP_MAC_MLX_BINARY]);

    // Match the exact @electron/universal call: minimatch(relPath, opts.x64ArchFiles, { matchBase: true })
    const pcReq = createRequire(resolve('apps/pc-app/package.json'));
    let minimatchFn: ((path: string, pattern: string, opts: { matchBase: boolean }) => boolean) | null = null;
    try {
      const uniReq = createRequire(pcReq.resolve('@electron/universal'));
      const mmPkg = uniReq(uniReq.resolve('minimatch/package.json')) as { version?: string };
      expect(mmPkg.version).toMatch(/^9\./);
      const mod = uniReq('minimatch') as { minimatch?: typeof minimatchFn };
      minimatchFn = mod.minimatch ?? (mod as unknown as typeof minimatchFn);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== 'MODULE_NOT_FOUND') throw err;
    }
    if (minimatchFn) {
      expect(minimatchFn('Contents/Resources/imcodes-speech-mlx', cfgWithMlx.mac.x64ArchFiles, { matchBase: true })).toBe(true);
      expect(minimatchFn('Contents/Resources/imcodes', cfgWithMlx.mac.x64ArchFiles, { matchBase: true })).toBe(false);
    }

    const appBuilder = loadOptionalAppBuilderLib();
    if (appBuilder) {
      await new appBuilder.Packager(
        { projectDir: resolve('apps/pc-app'), config: cfgWithMlx },
        new appBuilder.CancellationToken(),
      ).validateConfig();
    }
  });

  it('enforces --require-mlx fail-closed checks across helper build, verification, and runBuildPcApp while keeping x64 exempt', async () => {
    const work = makeTempDir('imcodes-pc-mlx-req-');
    const pkgDir = join(work, 'qwen3-asr');
    mkdirSync(pkgDir, { recursive: true });

    // 1. Missing Package.swift fails closed under requireMlx
    expect(() =>
      buildMacosSpeechMlxHelper({
        pkgDir,
        outDir: join(work, 'out-missing-pkg'),
        arch: 'arm64',
        requireMlx: true,
      }),
    ).toThrow(/MLX speech package missing/);

    writeFileSync(join(pkgDir, 'Package.swift'), '// swift-tools-version: 6.3\n');

    // 2. Build failure fails closed under requireMlx
    expect(() =>
      buildMacosSpeechMlxHelper({
        pkgDir,
        outDir: join(work, 'out-fail'),
        arch: 'universal',
        requireMlx: true,
        warnFn: () => {},
        execFn: () => {
          throw new Error('toolchain missing');
        },
      }),
    ).toThrow(/swift build for Qwen3-ASR MLX failed/);

    // 3. Binary produced without metallib fails closed and leaves no partial outDir binary
    const noMetallibOut = join(work, 'out-no-metallib');
    expect(() =>
      buildMacosSpeechMlxHelper({
        pkgDir,
        outDir: noMetallibOut,
        arch: 'arm64',
        requireMlx: true,
        warnFn: () => {},
        execFn: (cmd) => {
          if (cmd === 'xcodebuild') throw new Error('xcodebuild failed');
          const relDir = join(pkgDir, '.build', 'arm64-apple-macosx', 'release');
          mkdirSync(relDir, { recursive: true });
          writeFileSync(join(relDir, 'imcodes-speech-mlx'), '#!/bin/sh\necho "{}"\n', { mode: 0o755 });
          return '';
        },
      }),
    ).toThrow(/mlx\.metallib\/default\.metallib not generated/);
    expect(existsSync(join(noMetallibOut, 'imcodes-speech-mlx'))).toBe(false);

    // 4. Empty 0-byte metallib fails closed under requireMlx
    rmSync(join(pkgDir, '.build'), { recursive: true, force: true });
    expect(() =>
      buildMacosSpeechMlxHelper({
        pkgDir,
        outDir: join(work, 'out-empty-metallib'),
        arch: 'universal',
        requireMlx: true,
        warnFn: () => {},
        execFn: () => {
          const releaseDir = join(pkgDir, '.build', 'xcode-dd', 'Build', 'Products', 'Release');
          mkdirSync(releaseDir, { recursive: true });
          writeFileSync(join(releaseDir, 'imcodes-speech-mlx'), '#!/bin/sh\necho "{}"\n', { mode: 0o755 });
          writeFileSync(join(releaseDir, 'default.metallib'), Buffer.alloc(0));
          return '';
        },
      }),
    ).toThrow(/mlx\.metallib\/default\.metallib not generated/);

    // 5. Valid binary + non-empty metallib succeeds under requireMlx, and x64 remains exempt
    rmSync(join(pkgDir, '.build'), { recursive: true, force: true });
    const goodOut = join(work, 'out-good');
    const builtGood = buildMacosSpeechMlxHelper({
      pkgDir,
      outDir: goodOut,
      arch: 'universal',
      requireMlx: true,
      execFn: () => {
        const releaseDir = join(pkgDir, '.build', 'xcode-dd', 'Build', 'Products', 'Release');
        mkdirSync(releaseDir, { recursive: true });
        writeFileSync(join(releaseDir, 'imcodes-speech-mlx'), '#!/bin/sh\necho "{}"\n', { mode: 0o755 });
        writeFileSync(join(releaseDir, 'default.metallib'), 'METALLIB');
        return '';
      },
    });
    expect(builtGood).toEqual({
      binPath: join(goodOut, 'imcodes-speech-mlx'),
      metallibPath: join(goodOut, 'mlx.metallib'),
    });
    expect(
      buildMacosSpeechMlxHelper({
        pkgDir,
        outDir: join(work, 'out-x64'),
        arch: 'x64',
        requireMlx: true,
        execFn: () => {
          throw new Error('should not build MLX for x64');
        },
      }),
    ).toBeNull();

    // 6. verifyPackagedMacosApp requireMlx fail-closed behavior
    const appPath = join(work, 'IM.codes.app');
    const resDir = join(appPath, 'Contents', 'Resources');
    createTmuxFixture(resDir);
    const bundledImcodes = join(resDir, 'imcodes');
    const bundledSpeech = join(resDir, 'imcodes-speech');
    writeFileSync(bundledImcodes, '#!/bin/sh\necho 0.1.8\n', { mode: 0o755 });
    writeFileSync(bundledSpeech, '#!/bin/sh\necho "{}"\n', { mode: 0o755 });
    const mockVerifyExec = (cmd: string, args: string[]) => {
      if (cmd === '/usr/bin/lipo') return 'arm64 x86_64\n';
      if (cmd === '/usr/bin/otool') {
        return `${join(resDir, 'bin', 'tmux')}:\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1356.0.0)\n`;
      }
      if (args.includes('--version')) return '0.1.8\n';
      return '';
    };

    expect(() => verifyPackagedMacosApp(appPath, { execFn: mockVerifyExec, requireMlx: true })).toThrow(
      /Bundled imcodes-speech-mlx helper missing/,
    );
    const bundledMlx = join(resDir, 'imcodes-speech-mlx');
    mkdirSync(bundledMlx, { recursive: true });
    expect(() => verifyPackagedMacosApp(appPath, { execFn: mockVerifyExec, requireMlx: true })).toThrow(
      /Bundled imcodes-speech-mlx helper is not a regular file/,
    );
    rmSync(bundledMlx, { recursive: true, force: true });

    writeFileSync(bundledMlx, '#!/bin/sh\necho "{}"\n', { mode: 0o644 });
    chmodSync(bundledMlx, 0o644);
    expect(() => verifyPackagedMacosApp(appPath, { execFn: mockVerifyExec, requireMlx: true })).toThrow();

    chmodSync(bundledMlx, 0o755);
    expect(() => verifyPackagedMacosApp(appPath, { execFn: mockVerifyExec, requireMlx: true })).toThrow(
      /Bundled mlx\.metallib missing/,
    );
    expect(verifyPackagedMacosApp(appPath, { execFn: mockVerifyExec, requireMlx: false }).mlxMetallibPresent).toBe(false);

    // Directory named mlx.metallib must fail closed under requireMlx and stay false under optional fallback
    const bundledMetallib = join(resDir, 'mlx.metallib');
    mkdirSync(bundledMetallib, { recursive: true });
    expect(() => verifyPackagedMacosApp(appPath, { execFn: mockVerifyExec, requireMlx: true })).toThrow(
      /Bundled mlx\.metallib is not a regular file/,
    );
    expect(verifyPackagedMacosApp(appPath, { execFn: mockVerifyExec, requireMlx: false }).mlxMetallibPresent).toBe(false);
    rmSync(bundledMetallib, { recursive: true, force: true });

    writeFileSync(bundledMetallib, Buffer.alloc(0));
    expect(() => verifyPackagedMacosApp(appPath, { execFn: mockVerifyExec, requireMlx: true })).toThrow(
      /Bundled mlx\.metallib is empty/,
    );
    expect(verifyPackagedMacosApp(appPath, { execFn: mockVerifyExec, requireMlx: false }).mlxMetallibPresent).toBe(false);

    writeFileSync(bundledMetallib, 'METALLIB');
    const verifiedMlx = verifyPackagedMacosApp(appPath, { execFn: mockVerifyExec, requireMlx: true });
    expect(verifiedMlx.mlxSpeechPath).toBe(bundledMlx);
    expect(verifiedMlx.mlxMetallibPresent).toBe(true);

    // 7. runBuildPcApp propagates requireMlx on universal/arm64, verifyOnly, and exempts x64
    const buildMlxCalls: Array<{ arch: string; requireMlx: boolean }> = [];
    const verifyCalls: Array<{ requireMlx: boolean }> = [];
    let capturedUniversalConfig: { mac: { x64ArchFiles: string; binaries: string[]; extraResources: Array<{ from: string }> } } | null = null;
    await runBuildPcApp(
      {
        platform: 'darwin',
        arch: 'universal',
        version: '0.1.8',
        nodeExe: bundledImcodes,
        tmuxDir: resDir,
        outDir: join(work, 'rel-uni'),
        stageDir: join(work, 'stage-uni'),
        appPath,
        requireSign: false,
        requireNotarize: false,
        requireMlx: true,
        skipBuild: true,
        verifyOnly: false,
      },
      {
        platform: 'darwin',
        ensureBuiltNodeExeFn: () => bundledImcodes,
        ensureBuiltDaemonRuntimeFn: () => null,
        ensureBuiltBundledTmuxFn: async () => resDir,
        buildMacosSpeechHelperFn: () => bundledSpeech,
        buildMacosVisionOcrHelperFn: () => undefined,
        buildMacosSpeechMlxHelperFn: (args: { arch: string; requireMlx: boolean }) => {
          buildMlxCalls.push(args);
          return builtGood;
        },
        electronBuilderBuildFn: async ({ config }: { config: typeof capturedUniversalConfig }) => {
          capturedUniversalConfig = config;
          return [join(work, 'rel-uni', 'IM.codes-0.1.8-universal.dmg')];
        },
        verifyPackagedMacosAppFn: (targetApp: string, vOpts: { requireMlx: boolean }) => {
          verifyCalls.push({ requireMlx: vOpts.requireMlx });
          return verifyPackagedMacosApp(targetApp, { execFn: mockVerifyExec, requireMlx: vOpts.requireMlx });
        },
      },
    );
    expect(buildMlxCalls).toEqual([{ arch: 'universal', requireMlx: true }]);
    expect(verifyCalls).toEqual([{ requireMlx: true }]);
    expect(capturedUniversalConfig!.mac.x64ArchFiles).toBe(PC_APP_MAC_MLX_BINARY);
    expect(capturedUniversalConfig!.mac.binaries).toContain(PC_APP_MAC_MLX_BINARY);

    const verifyOnlyCalls: Array<{ requireMlx: boolean }> = [];
    await runBuildPcApp(
      {
        platform: 'darwin',
        arch: 'universal',
        version: '0.1.8',
        outDir: join(work, 'rel-uni'),
        stageDir: join(work, 'stage-uni'),
        appPath,
        requireSign: false,
        requireNotarize: false,
        requireMlx: true,
        skipBuild: true,
        verifyOnly: true,
      },
      {
        platform: 'darwin',
        verifyPackagedMacosAppFn: (targetApp: string, vOpts: { requireMlx: boolean }) => {
          verifyOnlyCalls.push({ requireMlx: vOpts.requireMlx });
          return verifyPackagedMacosApp(targetApp, { execFn: mockVerifyExec, requireMlx: vOpts.requireMlx });
        },
      },
    );
    expect(verifyOnlyCalls).toEqual([{ requireMlx: true }]);

    // x64 with --require-mlx must not enforce MLX in build or verification
    const x64VerifyCalls: Array<{ requireMlx: boolean }> = [];
    let capturedX64Config: { mac: { binaries: string[] } } | null = null;
    await runBuildPcApp(
      {
        platform: 'darwin',
        arch: 'x64',
        version: '0.1.8',
        nodeExe: bundledImcodes,
        tmuxDir: resDir,
        outDir: join(work, 'rel-x64'),
        stageDir: join(work, 'stage-x64'),
        appPath: join(work, 'x64-app', 'IM.codes.app'),
        requireSign: false,
        requireNotarize: false,
        requireMlx: true,
        skipBuild: true,
        verifyOnly: false,
      },
      {
        platform: 'darwin',
        ensureBuiltNodeExeFn: () => bundledImcodes,
        ensureBuiltDaemonRuntimeFn: () => null,
        ensureBuiltBundledTmuxFn: async () => resDir,
        buildMacosSpeechHelperFn: () => bundledSpeech,
        buildMacosVisionOcrHelperFn: () => undefined,
        buildMacosSpeechMlxHelperFn: (args: { arch: string; requireMlx: boolean }) => {
          expect(args).toEqual({ arch: 'x64', requireMlx: false });
          return null;
        },
        electronBuilderBuildFn: async ({ config }: { config: { mac: { binaries: string[]; extraResources: Array<{ from: string }> } } }) => {
          capturedX64Config = config;
          const x64ResDir = join(work, 'x64-app', 'IM.codes.app', 'Contents', 'Resources');
          mkdirSync(x64ResDir, { recursive: true });
          cpSync(config.mac.extraResources[0]!.from, x64ResDir, { recursive: true });
          return [join(work, 'rel-x64', 'IM.codes-0.1.8-x64.dmg')];
        },
        verifyPackagedMacosAppFn: (targetApp: string, vOpts: { requireMlx: boolean }) => {
          x64VerifyCalls.push({ requireMlx: vOpts.requireMlx });
          return verifyPackagedMacosApp(targetApp, { execFn: mockVerifyExec, requireMlx: vOpts.requireMlx });
        },
      },
    );
    expect(x64VerifyCalls).toEqual([{ requireMlx: false }]);
    expect(capturedX64Config!.mac.binaries).not.toContain(PC_APP_MAC_MLX_BINARY);

    // 8. Simulated x64 host: --verify-only with explicit --app-path and NO --arch still enforces --require-mlx,
    //    explicit --arch x64 exempts it, and omitted --app-path uses host default arch to locate mac/IM.codes.app.
    const x64HostExplicitAppOpts = parseBuildPcAppArgs(
      ['--platform', 'darwin', '--verify-only', '--app-path', appPath, '--require-mlx'],
      { platform: 'darwin', hostArch: 'x64' },
    );
    expect(x64HostExplicitAppOpts.arch).toBe('x64');
    expect(x64HostExplicitAppOpts.archExplicit).toBe(false);
    const x64HostVerifyCalls: Array<{ app: string; requireMlx: boolean }> = [];
    await runBuildPcApp(x64HostExplicitAppOpts, {
      platform: 'darwin',
      verifyPackagedMacosAppFn: (targetApp: string, vOpts: { requireMlx: boolean }) => {
        x64HostVerifyCalls.push({ app: targetApp, requireMlx: vOpts.requireMlx });
        return verifyPackagedMacosApp(targetApp, { execFn: mockVerifyExec, requireMlx: vOpts.requireMlx });
      },
    });
    expect(x64HostVerifyCalls).toEqual([{ app: appPath, requireMlx: true }]);

    const x64HostExplicitArchOpts = parseBuildPcAppArgs(
      ['--platform', 'darwin', '--verify-only', '--app-path', appPath, '--arch', 'x64', '--require-mlx'],
      { platform: 'darwin', hostArch: 'x64' },
    );
    expect(x64HostExplicitArchOpts.arch).toBe('x64');
    expect(x64HostExplicitArchOpts.archExplicit).toBe(true);
    const x64HostExplicitArchCalls: Array<{ app: string; requireMlx: boolean }> = [];
    await runBuildPcApp(x64HostExplicitArchOpts, {
      platform: 'darwin',
      verifyPackagedMacosAppFn: (targetApp: string, vOpts: { requireMlx: boolean }) => {
        x64HostExplicitArchCalls.push({ app: targetApp, requireMlx: vOpts.requireMlx });
        return verifyPackagedMacosApp(targetApp, { execFn: mockVerifyExec, requireMlx: vOpts.requireMlx });
      },
    });
    expect(x64HostExplicitArchCalls).toEqual([{ app: appPath, requireMlx: false }]);

    const x64HostDefaultPathOpts = parseBuildPcAppArgs(
      ['--platform', 'darwin', '--verify-only', '--out-dir', join(work, 'rel-x64-verify'), '--require-mlx'],
      { platform: 'darwin', hostArch: 'x64' },
    );
    const defaultVerifyCalls: Array<{ app: string; requireMlx: boolean }> = [];
    await runBuildPcApp(x64HostDefaultPathOpts, {
      platform: 'darwin',
      verifyPackagedMacosAppFn: (targetApp: string, vOpts: { requireMlx: boolean }) => {
        defaultVerifyCalls.push({ app: targetApp, requireMlx: vOpts.requireMlx });
        return { ok: true };
      },
    });
    expect(defaultVerifyCalls).toEqual([
      { app: resolveElectronBuilderMacAppPath(join(work, 'rel-x64-verify'), 'x64'), requireMlx: false },
    ]);
  });

  it('enforces --require-win-asr fail-closed gating, stages lib+bin DLLs, and verifies probe localAsrSupported', async () => {
    const {
      parseBuildPcAppArgs,
      buildWindowsSpeechHelper,
      verifyPackagedWindowsDir,
      runBuildPcApp,
    } = await import('../../scripts/build-pc-app.mjs');

    // 1. CLI flag parsing
    const parsedWin = parseBuildPcAppArgs(
      ['--platform', 'win32', '--arch', 'x64', '--require-win-asr'],
      { platform: 'win32', hostArch: 'x64' },
    );
    expect(parsedWin.requireWinAsr).toBe(true);
    const parsedDefault = parseBuildPcAppArgs(['--platform', 'win32'], { platform: 'win32', hostArch: 'x64' });
    expect(parsedDefault.requireWinAsr).toBe(false);

    // 2. buildWindowsSpeechHelper fails closed when requireWinAsr=true and SDK is missing; warns cleanly when false
    const work = makeTempDir();
    const srcDir = join(work, 'win-src');
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(join(srcDir, 'CMakeLists.txt'), 'cmake_minimum_required(VERSION 3.20)\n', 'utf8');

    const warnings: string[] = [];
    const devStubResult = buildWindowsSpeechHelper({
      srcDir,
      outDir: join(work, 'out-dev'),
      requireWinAsr: false,
      warnFn: (msg: string) => warnings.push(msg),
      execFn: () => { throw new Error('cmake unavailable'); },
      env: {},
    });
    expect(devStubResult).toBeNull();
    expect(warnings.some((w) => w.includes('CMake build for imcodes-speech-win.exe failed'))).toBe(true);

    expect(() =>
      buildWindowsSpeechHelper({
        srcDir,
        outDir: join(work, 'out-strict-no-sdk'),
        requireWinAsr: true,
        execFn: () => {},
        env: {},
      }),
    ).toThrow(/--require-win-asr/);

    // 3. buildWindowsSpeechHelper stages DLLs deduplicated across runtimes/win-x64/native and bin/x64-win, excludes DirectML.Debug.dll & debug CRTs, bundles 4 MSVC CRT DLLs, passes IMCODES_REQUIRE_ONNXRUNTIME=ON
    const sdkDir = join(work, 'ort-win-sdk');
    mkdirSync(join(sdkDir, 'build', 'native', 'include'), { recursive: true });
    mkdirSync(join(sdkDir, 'runtimes', 'win-x64', 'native'), { recursive: true });
    mkdirSync(join(sdkDir, 'bin', 'x64-win'), { recursive: true });
    writeFileSync(join(sdkDir, 'build', 'native', 'include', 'onnxruntime_cxx_api.h'), '// stub ort\n', 'utf8');
    writeFileSync(join(sdkDir, 'build', 'native', 'include', 'dml_provider_factory.h'), '// stub dml\n', 'utf8');
    writeFileSync(join(sdkDir, 'runtimes', 'win-x64', 'native', 'onnxruntime.lib'), 'LIB-ort', 'utf8');
    writeFileSync(join(sdkDir, 'runtimes', 'win-x64', 'native', 'onnxruntime.dll'), 'MZ-ort-native', 'utf8');
    writeFileSync(join(sdkDir, 'runtimes', 'win-x64', 'native', 'onnxruntime_providers_shared.dll'), 'MZ-shared', 'utf8');
    writeFileSync(join(sdkDir, 'bin', 'x64-win', 'onnxruntime.dll'), 'MZ-ort-bin-dup', 'utf8');
    writeFileSync(join(sdkDir, 'bin', 'x64-win', 'DirectML.dll'), 'MZ-dml-bin', 'utf8');
    writeFileSync(join(sdkDir, 'bin', 'x64-win', 'DirectML.Debug.dll'), 'MZ-dml-debug', 'utf8');

    const vcRedistRoot = join(work, 'vc-tools-redist');
    const vcX64Crt = join(vcRedistRoot, 'x64', 'Microsoft.VC143.CRT');
    const vcDebugCrt = join(vcRedistRoot, 'debug_nonredist', 'x64', 'Microsoft.VC143.DebugCRT');
    mkdirSync(vcX64Crt, { recursive: true });
    mkdirSync(vcDebugCrt, { recursive: true });
    for (const crtDll of REQUIRED_WIN_CRT_DLLS) {
      // Mix uppercase filename to verify case-insensitive matching & deterministic output casing
      const fileName = crtDll === 'vcruntime140.dll' ? 'VCRUNTIME140.DLL' : crtDll;
      writeFileSync(join(vcX64Crt, fileName), `MZ-${crtDll}`, 'utf8');
    }
    writeFileSync(join(vcX64Crt, 'vcruntime140d.dll'), 'MZ-debug-vcrt', 'utf8');
    writeFileSync(join(vcX64Crt, 'msvcp140d.dll'), 'MZ-debug-msvcp', 'utf8');
    writeFileSync(join(vcX64Crt, 'unrelated_mfc140.dll'), 'MZ-unrelated', 'utf8');
    writeFileSync(join(vcDebugCrt, 'vcruntime140d.dll'), 'MZ-debug-nonredist', 'utf8');

    const cmakeInvocations: string[][] = [];
    const strictBuilt = buildWindowsSpeechHelper({
      srcDir,
      outDir: join(work, 'out-strict'),
      requireWinAsr: true,
      env: { IMCODES_ONNXRUNTIME_WIN_DIR: sdkDir, VCToolsRedistDir: vcRedistRoot },
      execFn: (_cmd: string, args: string[]) => {
        cmakeInvocations.push(args);
        if (args.includes('--build')) {
          mkdirSync(join(srcDir, 'build', 'Release'), { recursive: true });
          writeFileSync(join(srcDir, 'build', 'Release', 'imcodes-speech-win.exe'), 'MZ-win-asr', 'utf8');
        }
      },
    });
    expect(cmakeInvocations[0]).toContain(`-DONNXRUNTIME_DIR=${sdkDir}`);
    expect(cmakeInvocations[0]).toContain('-DIMCODES_REQUIRE_ONNXRUNTIME=ON');
    expect(strictBuilt).not.toBeNull();
    expect(strictBuilt!.runtimeDlls.map((p: string) => p.split(/[\\/]/).pop()).sort()).toEqual([
      'DirectML.dll',
      'msvcp140.dll',
      'msvcp140_1.dll',
      'onnxruntime.dll',
      'onnxruntime_providers_shared.dll',
      'vcruntime140.dll',
      'vcruntime140_1.dll',
    ]);
    // runtimes/win-x64/native takes precedence over duplicate in bin/x64-win
    expect(readFileSync(join(work, 'out-strict', 'onnxruntime.dll'), 'utf8')).toBe('MZ-ort-native');
    expect(existsSync(join(work, 'out-strict', 'DirectML.Debug.dll'))).toBe(false);
    expect(existsSync(join(work, 'out-strict', 'vcruntime140d.dll'))).toBe(false);
    expect(existsSync(join(work, 'out-strict', 'msvcp140d.dll'))).toBe(false);
    expect(existsSync(join(work, 'out-strict', 'unrelated_mfc140.dll'))).toBe(false);

    // Missing any required VC++ CRT DLL fails closed under requireWinAsr (even when ORT + DirectML exist)
    expect(() =>
      buildWindowsSpeechHelper({
        srcDir,
        outDir: join(work, 'out-missing-crt'),
        requireWinAsr: true,
        env: { IMCODES_ONNXRUNTIME_WIN_DIR: sdkDir },
        hostPlatform: 'linux',
        execFn: (_cmd: string, args: string[]) => {
          if (args.includes('--build')) {
            mkdirSync(join(srcDir, 'build', 'Release'), { recursive: true });
            writeFileSync(join(srcDir, 'build', 'Release', 'imcodes-speech-win.exe'), 'MZ-win-asr', 'utf8');
          }
        },
      }),
    ).toThrow(/vcruntime140\.dll.*msvcp140\.dll.*--require-win-asr/);

    // Missing required DirectML.dll fails closed under requireWinAsr
    rmSync(join(sdkDir, 'bin', 'x64-win', 'DirectML.dll'));
    expect(() =>
      buildWindowsSpeechHelper({
        srcDir,
        outDir: join(work, 'out-missing-dll'),
        requireWinAsr: true,
        env: { IMCODES_ONNXRUNTIME_WIN_DIR: sdkDir, VCToolsRedistDir: vcRedistRoot },
        execFn: (_cmd: string, args: string[]) => {
          if (args.includes('--build')) {
            mkdirSync(join(srcDir, 'build', 'Release'), { recursive: true });
            writeFileSync(join(srcDir, 'build', 'Release', 'imcodes-speech-win.exe'), 'MZ-win-asr', 'utf8');
          }
        },
      }),
    ).toThrow(/DirectML\.dll.*--require-win-asr/);

    // 3b. Prebuilt IMCODES_WIN_SPEECH_BIN_PATH + DLLs still validates current SDK when requireWinAsr=true
    const prebuiltDir = join(work, 'prebuilt-win');
    mkdirSync(prebuiltDir, { recursive: true });
    const prebuiltExe = join(prebuiltDir, 'imcodes-speech-win.exe');
    writeFileSync(prebuiltExe, 'MZ-prebuilt-win', 'utf8');
    writeFileSync(join(prebuiltDir, 'onnxruntime.dll'), 'MZ-prebuilt-ort', 'utf8');
    writeFileSync(join(prebuiltDir, 'DirectML.dll'), 'MZ-prebuilt-dml', 'utf8');
    expect(() =>
      buildWindowsSpeechHelper({
        outDir: join(work, 'out-prebuilt-no-sdk'),
        requireWinAsr: true,
        env: { IMCODES_WIN_SPEECH_BIN_PATH: prebuiltExe },
      }),
    ).toThrow(/ONNX Runtime DirectML Windows SDK missing or incomplete.*--require-win-asr/);

    const sdkNoLib = join(work, 'sdk-no-lib');
    mkdirSync(join(sdkNoLib, 'build', 'native', 'include'), { recursive: true });
    writeFileSync(join(sdkNoLib, 'build', 'native', 'include', 'onnxruntime_cxx_api.h'), '// header only\n', 'utf8');
    writeFileSync(join(sdkNoLib, 'build', 'native', 'include', 'dml_provider_factory.h'), '// dml header only\n', 'utf8');
    expect(() =>
      buildWindowsSpeechHelper({
        outDir: join(work, 'out-prebuilt-missing-lib'),
        requireWinAsr: true,
        env: {
          IMCODES_WIN_SPEECH_BIN_PATH: prebuiltExe,
          IMCODES_ONNXRUNTIME_WIN_DIR: sdkNoLib,
        },
      }),
    ).toThrow(/ONNX Runtime DirectML Windows SDK missing or incomplete.*--require-win-asr/);

    writeFileSync(join(sdkDir, 'bin', 'x64-win', 'DirectML.dll'), 'MZ-dml-bin-restored', 'utf8');
    const prebuiltWithValidSdk = buildWindowsSpeechHelper({
      outDir: join(work, 'out-prebuilt-valid'),
      requireWinAsr: true,
      env: {
        IMCODES_WIN_SPEECH_BIN_PATH: prebuiltExe,
        IMCODES_ONNXRUNTIME_WIN_DIR: sdkDir,
        IMCODES_WIN_VCREDIST_DIR: vcX64Crt,
      },
    });
    expect(prebuiltWithValidSdk).not.toBeNull();
    expect(prebuiltWithValidSdk!.runtimeDlls.some((p: string) => p.endsWith('onnxruntime.dll'))).toBe(true);
    expect(prebuiltWithValidSdk!.runtimeDlls.some((p: string) => p.endsWith('DirectML.dll'))).toBe(true);
    for (const crtDll of REQUIRED_WIN_CRT_DLLS) {
      expect(prebuiltWithValidSdk!.runtimeDlls.some((p: string) => p.endsWith(crtDll))).toBe(true);
    }

    // 3c. CMakeLists.txt must not reuse cached IMCODES_ORT_LIBRARY from SDK A when reconfiguring to header-only SDK B
    const cmakeProbe = spawnSync('cmake', ['--version'], { encoding: 'utf8' });
    if (cmakeProbe.status === 0) {
      const realWinSrc = resolve('apps/pc-app/native/win');
      const sdkA = join(work, 'cmake-sdk-a');
      const sdkB = join(work, 'cmake-sdk-b');
      const cmakeBuild = join(work, 'cmake-reconfig-build');
      mkdirSync(join(sdkA, 'build', 'native', 'include'), { recursive: true });
      mkdirSync(join(sdkA, 'runtimes', 'win-x64', 'native'), { recursive: true });
      mkdirSync(join(sdkB, 'build', 'native', 'include'), { recursive: true });
      writeFileSync(join(sdkA, 'build', 'native', 'include', 'onnxruntime_cxx_api.h'), '// sdk A\n', 'utf8');
      writeFileSync(join(sdkB, 'build', 'native', 'include', 'onnxruntime_cxx_api.h'), '// sdk B\n', 'utf8');
      const mockLibName = process.platform === 'win32'
        ? 'onnxruntime.lib'
        : process.platform === 'darwin'
          ? 'libonnxruntime.dylib'
          : 'libonnxruntime.so';
      writeFileSync(join(sdkA, 'runtimes', 'win-x64', 'native', mockLibName), 'mock-lib-a', 'utf8');

      const cfgA = spawnSync(
        'cmake',
        ['-S', realWinSrc, '-B', cmakeBuild, `-DONNXRUNTIME_DIR=${sdkA}`, '-DIMCODES_REQUIRE_ONNXRUNTIME=ON'],
        { encoding: 'utf8' },
      );
      expect(cfgA.status, cfgA.stderr).toBe(0);
      const cacheText = readFileSync(join(cmakeBuild, 'CMakeCache.txt'), 'utf8');
      const cachedLibMatch = cacheText.match(/^IMCODES_ORT_LIBRARY:FILEPATH=(.+)$/m);
      expect(cachedLibMatch).not.toBeNull();
      expect(cachedLibMatch![1]!.trim().replaceAll('\\', '/')).toBe(
        join(sdkA, 'runtimes', 'win-x64', 'native', mockLibName).replaceAll('\\', '/'),
      );

      const cfgB = spawnSync(
        'cmake',
        ['-S', realWinSrc, '-B', cmakeBuild, `-DONNXRUNTIME_DIR=${sdkB}`, '-DIMCODES_REQUIRE_ONNXRUNTIME=ON'],
        { encoding: 'utf8' },
      );
      expect(cfgB.status).not.toBe(0);
      expect(`${cfgB.stdout}\n${cfgB.stderr}`).toContain('ONNX Runtime Windows SDK missing or incomplete');
    }

    // 3d. buildLinuxSpeechHelper & Linux stagePcAppResources
    const linuxSrcDir = join(work, 'linux-src');
    mkdirSync(linuxSrcDir, { recursive: true });
    writeFileSync(join(linuxSrcDir, 'CMakeLists.txt'), 'cmake_minimum_required(VERSION 3.20)\n', 'utf8');
    const linuxSdk = join(work, 'ort-linux-sdk');
    mkdirSync(join(linuxSdk, 'buildTransitive', 'native', 'include'), { recursive: true });
    mkdirSync(join(linuxSdk, 'runtimes', 'linux-x64', 'native'), { recursive: true });
    writeFileSync(join(linuxSdk, 'buildTransitive', 'native', 'include', 'onnxruntime_cxx_api.h'), '// linux ort\n', 'utf8');
    writeFileSync(join(linuxSdk, 'runtimes', 'linux-x64', 'native', 'libonnxruntime.so'), 'ELF-ort', 'utf8');
    writeFileSync(join(linuxSdk, 'runtimes', 'linux-x64', 'native', 'libonnxruntime_providers_cuda.so'), 'ELF-cuda', 'utf8');
    const linuxCmakeCalls: string[][] = [];
    const builtLinux = buildLinuxSpeechHelper({
      srcDir: linuxSrcDir,
      outDir: join(work, 'out-linux'),
      requireLinuxAsr: true,
      env: { IMCODES_ONNXRUNTIME_LINUX_DIR: linuxSdk },
      execFn: (_cmd: string, args: string[]) => {
        linuxCmakeCalls.push(args);
        if (args.includes('--build')) {
          mkdirSync(join(linuxSrcDir, 'build'), { recursive: true });
          writeFileSync(join(linuxSrcDir, 'build', 'imcodes-speech-linux'), '#!/bin/sh\n', { mode: 0o755 });
        }
      },
    });
    expect(linuxCmakeCalls[0]).toContain(`-DONNXRUNTIME_DIR=${linuxSdk}`);
    expect(linuxCmakeCalls[0]).toContain('-DIMCODES_REQUIRE_ONNXRUNTIME=ON');
    expect(builtLinux).not.toBeNull();
    expect(builtLinux!.runtimeLibs.map((p: string) => p.split(/[\\/]/).pop()).sort()).toEqual([
      'libonnxruntime.so',
      'libonnxruntime.so.1',
      'libonnxruntime_providers_cuda.so',
    ]);
    const linuxDaemonExe = join(work, 'imcodes-linux');
    writeFileSync(linuxDaemonExe, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const stagedLinux = stagePcAppResources({
      platform: 'linux',
      nodeExePath: linuxDaemonExe,
      linuxSpeechBinPath: builtLinux!.binPath,
      linuxSpeechRuntimeLibs: builtLinux!.runtimeLibs,
      requireLinuxAsr: true,
      stageDir: join(work, 'stage-linux'),
    });
    expect(existsSync(stagedLinux.linuxSpeechBinPath!)).toBe(true);
    expect(existsSync(join(work, 'stage-linux', 'libonnxruntime.so'))).toBe(true);
    expect(existsSync(join(work, 'stage-linux', 'libonnxruntime.so.1'))).toBe(true);

    // 4. verifyPackagedWindowsDir checks helper, DLLs (onnxruntime + DirectML), and probe localAsrSupported: true
    const winUnpacked = join(work, 'win-unpacked');
    mkdirSync(join(winUnpacked, 'resources'), { recursive: true });
    writeFileSync(join(winUnpacked, 'IM.codes.exe'), 'MZ-shell', 'utf8');
    writeFileSync(join(winUnpacked, 'resources', 'imcodes.exe'), 'MZ-daemon', 'utf8');

    expect(() =>
      verifyPackagedWindowsDir(winUnpacked, { requireWinAsr: true }),
    ).toThrow(/imcodes-speech-win\.exe missing/);

    writeFileSync(join(winUnpacked, 'resources', 'imcodes-speech-win.exe'), 'MZ-helper', 'utf8');
    writeFileSync(join(winUnpacked, 'resources', 'onnxruntime.dll'), 'MZ-ort', 'utf8');
    expect(() =>
      verifyPackagedWindowsDir(winUnpacked, { requireWinAsr: true }),
    ).toThrow(/DirectML\.dll/);

    writeFileSync(join(winUnpacked, 'resources', 'DirectML.dll'), 'MZ-dml', 'utf8');
    expect(() =>
      verifyPackagedWindowsDir(winUnpacked, { requireWinAsr: true }),
    ).toThrow(/vcruntime140\.dll.*--require-win-asr/);

    // Empty 0-byte CRT DLL still fails closed
    for (const crtDll of REQUIRED_WIN_CRT_DLLS) {
      writeFileSync(join(winUnpacked, 'resources', crtDll), crtDll === 'msvcp140_1.dll' ? '' : `MZ-${crtDll}`, 'utf8');
    }
    expect(() =>
      verifyPackagedWindowsDir(winUnpacked, { requireWinAsr: true }),
    ).toThrow(/msvcp140_1\.dll.*--require-win-asr/);

    writeFileSync(join(winUnpacked, 'resources', 'msvcp140_1.dll'), 'MZ-msvcp140_1.dll', 'utf8');
    expect(() =>
      verifyPackagedWindowsDir(winUnpacked, {
        requireWinAsr: true,
        platform: 'win32',
        env: { ...process.env, SystemRoot: 'C:\\Windows' },
        execFn: (_cmd: string, args: string[]) => {
          if (args[0] === '--version') return '0.1.10\n';
          if (args[0] === 'probe') return JSON.stringify({ ok: true, localAsrSupported: false });
          return '';
        },
      }),
    ).toThrow(/probe failed localAsrSupported/);

    const verified = verifyPackagedWindowsDir(winUnpacked, {
      requireWinAsr: true,
      platform: 'win32',
      env: { ...process.env, SystemRoot: 'C:\\Windows' },
      execFn: (_cmd: string, args: string[]) => {
        if (args[0] === '--version') return '0.1.10\n';
        if (args[0] === 'probe') return JSON.stringify({ ok: true, localAsrSupported: true });
        return '';
      },
    });
    expect(verified.winSpeechPresent).toBe(true);
    expect(verified.winAsrProbeVerified).toBe(true);
    expect(verified.manifestVerified).toBe(true);

    // 5. runBuildPcApp propagates requireWinAsr to build + verify
    const verifyOnlyStrictCalls: Array<{ requireWinAsr: boolean }> = [];
    await runBuildPcApp(
      {
        platform: 'win32',
        arch: 'x64',
        winDir: winUnpacked,
        requireWinAsr: true,
        verifyOnly: true,
      },
      {
        platform: 'win32',
        verifyPackagedWindowsDirFn: (_dir: string, vOpts: { requireWinAsr: boolean }) => {
          verifyOnlyStrictCalls.push({ requireWinAsr: vOpts.requireWinAsr });
          return { winAsrProbeVerified: true };
        },
      },
    );
    expect(verifyOnlyStrictCalls).toEqual([{ requireWinAsr: true }]);

    // 6. C++/CI contract checks
    const cppSrc = readFileSync('apps/pc-app/native/win/imcodes-speech-win.cpp', 'utf8');
    expect(cppSrc).toContain('#ifdef IMCODES_HAS_ONNXRUNTIME');
    expect(cppSrc).toContain('\\"localAsrSupported\\":true}');
    expect(cppSrc).toContain('\\"localAsrSupported\\":false}');
    const linuxCppSrc = readFileSync('apps/pc-app/native/linux/imcodes-speech-linux.cpp', 'utf8');
    expect(linuxCppSrc).toContain('#ifdef IMCODES_HAS_ONNXRUNTIME');
    expect(linuxCppSrc).toContain('\\"localAsrSupported\\":true}');
    expect(linuxCppSrc).toContain('\\"localAsrSupported\\":false}');
    const wfYml = readFileSync('.github/workflows/build-pc-app.yml', 'utf8');
    expect(wfYml).toContain('IMCODES_ONNXRUNTIME_WIN_DIR');
    expect(wfYml).toContain('Microsoft.ML.OnnxRuntime.DirectML');
    expect(wfYml).toContain('Microsoft.AI.DirectML');
    expect(wfYml).toContain('--require-win-asr');
    expect(wfYml).not.toMatch(/\bunzip\b/);
    expect(wfYml).toContain('[System.IO.Compression.ZipFile]::ExtractToDirectory');
    const parsedWf = parseYaml(wfYml) as { jobs: { 'build-windows': { steps: Array<{ name?: string; run?: string }> } } };
    const winOrtStep = parsedWf.jobs['build-windows'].steps.find((s) => s.name === 'Download and verify ONNX Runtime DirectML Windows x64 SDK');
    expect(winOrtStep?.run).toContain('extract_nupkg "${ORT_NUPKG}" "${ORT_DIR}"');
    expect(winOrtStep?.run).toContain('extract_nupkg "${DML_NUPKG}" "${DML_DIR}"');
    expect(winOrtStep?.run).toContain('dumpbin');
    expect(REQUIRED_WIN_ASR_DLLS).toEqual([
      'onnxruntime.dll',
      'DirectML.dll',
      'vcruntime140.dll',
      'vcruntime140_1.dll',
      'msvcp140.dll',
      'msvcp140_1.dll',
    ]);
  });

  it('resolves VC++ CRT redist dirs separately for x64 vs arm64, skips System32 for arm64, and handles failing vswhere gracefully', () => {
    const work = makeTempDir();
    const redistRoot = join(work, 'vs-install', 'VC', 'Redist', 'MSVC');
    const oldX64Crt = join(redistRoot, '14.38.33130', 'x64', 'Microsoft.VC143.CRT');
    const newX64Crt = join(redistRoot, '14.42.34433', 'x64', 'Microsoft.VC143.CRT');
    const newArm64Crt = join(redistRoot, '14.42.34433', 'arm64', 'Microsoft.VC143.CRT');
    const debugCrt = join(redistRoot, '14.42.34433', 'debug_nonredist', 'x64', 'Microsoft.VC143.DebugCRT');
    const vswherePath = join(work, 'pf86', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
    const sysRoot = join(work, 'Windows');
    mkdirSync(oldX64Crt, { recursive: true });
    mkdirSync(newX64Crt, { recursive: true });
    mkdirSync(newArm64Crt, { recursive: true });
    mkdirSync(debugCrt, { recursive: true });
    mkdirSync(join(work, 'pf86', 'Microsoft Visual Studio', 'Installer'), { recursive: true });
    mkdirSync(join(sysRoot, 'System32'), { recursive: true });
    writeFileSync(vswherePath, 'MZ-vswhere', 'utf8');

    const vsInstallDir = join(work, 'vs-install');
    const x64Dirs = resolveWinVcRedistDirs({
      arch: 'x64',
      env: {
        'ProgramFiles(x86)': join(work, 'pf86'),
        SystemRoot: sysRoot,
      },
      hostPlatform: 'win32',
      hostArch: 'x64',
      execFn: () => `${vsInstallDir}\r\n`,
    });
    expect(x64Dirs).toEqual([newX64Crt, oldX64Crt, join(sysRoot, 'System32')]);

    // arm64 must select arm64 redist dir and NEVER fall back to x64 System32
    const arm64Dirs = resolveWinVcRedistDirs({
      arch: 'arm64',
      env: {
        'ProgramFiles(x86)': join(work, 'pf86'),
        SystemRoot: sysRoot,
      },
      hostPlatform: 'win32',
      hostArch: 'x64',
      execFn: () => `${vsInstallDir}\r\n`,
    });
    expect(arm64Dirs).toEqual([newArm64Crt]);
    expect(arm64Dirs).not.toContain(join(sysRoot, 'System32'));
    expect(arm64Dirs).not.toContain(newX64Crt);

    // Failing vswhere.exe is handled gracefully without throwing
    const fallbackDirs = resolveWinVcRedistDirs({
      arch: 'x64',
      env: {
        'ProgramFiles(x86)': join(work, 'pf86'),
        SystemRoot: sysRoot,
      },
      hostPlatform: 'win32',
      hostArch: 'x64',
      execFn: () => { throw new Error('EACCES: vswhere unreadable'); },
    });
    expect(fallbackDirs).toEqual([join(sysRoot, 'System32')]);

    // Non-Windows host or throwing vswhere with arm64 returns []
    const emptyArm64Dirs = resolveWinVcRedistDirs({
      arch: 'arm64',
      env: { 'ProgramFiles(x86)': join(work, 'pf86'), SystemRoot: sysRoot },
      hostPlatform: 'linux',
      hostArch: 'x64',
      execFn: () => { throw new Error('ENOENT'); },
    });
    expect(emptyArm64Dirs).toEqual([]);

    // collectRequiredWinCrtDlls skips 0-byte placeholders and picks valid DLL from later directory, deterministically cased
    const emptyDir = join(work, 'crt-empty');
    const goodDir = join(work, 'crt-good');
    const destDir = join(work, 'crt-dest');
    mkdirSync(emptyDir, { recursive: true });
    mkdirSync(goodDir, { recursive: true });
    mkdirSync(destDir, { recursive: true });
    writeFileSync(join(emptyDir, 'vcruntime140.dll'), '', 'utf8');
    writeFileSync(join(goodDir, 'VCRUNTIME140.DLL'), 'MZ-vcruntime140', 'utf8');
    writeFileSync(join(goodDir, 'vcruntime140d.dll'), 'MZ-debug', 'utf8');
    const copied = collectRequiredWinCrtDlls([emptyDir, goodDir], destDir);
    expect(copied.map((p: string) => p.split(/[\\/]/).pop())).toEqual(['vcruntime140.dll']);
    expect(readFileSync(join(destDir, 'vcruntime140.dll'), 'utf8')).toBe('MZ-vcruntime140');
    expect(existsSync(join(destDir, 'vcruntime140d.dll'))).toBe(false);

    // P0 #1 counterexample: ARM64 build with mixed x64+arm64 SDK must NEVER pull CRT or DirectML from x64 SDK,
    // and authoritative VCToolsRedistDir/arm64 wins over stale CRTs beside prebuilt helper.
    const mixedSdk = join(work, 'mixed-sdk');
    mkdirSync(join(mixedSdk, 'build', 'native', 'include'), { recursive: true });
    mkdirSync(join(mixedSdk, 'runtimes', 'win-arm64', 'native'), { recursive: true });
    mkdirSync(join(mixedSdk, 'runtimes', 'win-x64', 'native'), { recursive: true });
    mkdirSync(join(mixedSdk, 'bin', 'arm64-win'), { recursive: true });
    mkdirSync(join(mixedSdk, 'bin', 'x64-win'), { recursive: true });
    writeFileSync(join(mixedSdk, 'build', 'native', 'include', 'onnxruntime_cxx_api.h'), '// ort\n', 'utf8');
    writeFileSync(join(mixedSdk, 'build', 'native', 'include', 'dml_provider_factory.h'), '// dml\n', 'utf8');
    writeFileSync(join(mixedSdk, 'runtimes', 'win-arm64', 'native', 'onnxruntime.lib'), 'LIB-arm64', 'utf8');
    writeFileSync(join(mixedSdk, 'runtimes', 'win-arm64', 'native', 'onnxruntime.dll'), 'MZ-arm64-ort', 'utf8');
    writeFileSync(join(mixedSdk, 'runtimes', 'win-arm64', 'native', 'onnxruntime_providers_shared.dll'), 'MZ-arm64-shared', 'utf8');
    writeFileSync(join(mixedSdk, 'bin', 'arm64-win', 'DirectML.dll'), 'MZ-arm64-dml', 'utf8');
    writeFileSync(join(mixedSdk, 'bin', 'x64-win', 'DirectML.dll'), 'MZ-x64-dml', 'utf8');
    for (const crtDll of REQUIRED_WIN_CRT_DLLS) {
      writeFileSync(join(mixedSdk, 'runtimes', 'win-x64', 'native', crtDll), `X64-SDK-${crtDll}`, 'utf8');
      writeFileSync(join(newArm64Crt, crtDll), `ARM64-REDIST-${crtDll}`, 'utf8');
    }
    const arm64SrcDir = join(work, 'arm64-src');
    mkdirSync(arm64SrcDir, { recursive: true });
    writeFileSync(join(arm64SrcDir, 'CMakeLists.txt'), 'cmake_minimum_required(VERSION 3.20)\n', 'utf8');
    const arm64Out = join(work, 'arm64-out');
    const arm64Built = buildWindowsSpeechHelper({
      srcDir: arm64SrcDir,
      outDir: arm64Out,
      arch: 'arm64',
      requireWinAsr: true,
      hostPlatform: 'win32',
      hostArch: 'x64',
      env: {
        IMCODES_ONNXRUNTIME_WIN_DIR: mixedSdk,
        VCToolsRedistDir: join(redistRoot, '14.42.34433'),
        SystemRoot: sysRoot,
      },
      execFn: (_cmd: string, args: string[]) => {
        if (args.includes('--build')) {
          mkdirSync(join(arm64SrcDir, 'build', 'Release'), { recursive: true });
          writeFileSync(join(arm64SrcDir, 'build', 'Release', 'imcodes-speech-win.exe'), 'MZ-arm64-bin', 'utf8');
        }
      },
    });
    expect(arm64Built).not.toBeNull();
    expect(readFileSync(join(arm64Out, 'DirectML.dll'), 'utf8')).toBe('MZ-arm64-dml');
    for (const crtDll of REQUIRED_WIN_CRT_DLLS) {
      expect(readFileSync(join(arm64Out, crtDll), 'utf8')).toBe(`ARM64-REDIST-${crtDll}`);
    }

    // ARM64 prebuilt helper with stale x64 CRTs beside it still uses authoritative VCToolsRedistDir/arm64
    const arm64PrebuiltDir = join(work, 'arm64-prebuilt');
    mkdirSync(arm64PrebuiltDir, { recursive: true });
    const arm64PrebuiltExe = join(arm64PrebuiltDir, 'imcodes-speech-win.exe');
    writeFileSync(arm64PrebuiltExe, 'MZ-arm64-prebuilt', 'utf8');
    for (const crtDll of REQUIRED_WIN_CRT_DLLS) {
      writeFileSync(join(arm64PrebuiltDir, crtDll), `STALE-X64-${crtDll}`, 'utf8');
    }
    // P0 #2 counterexample: suffixed debug CRT DLLs must be excluded while keeping valid provider DLL
    const debugDecoys = [
      'msvcp140d.dll',
      'msvcp140d_1.dll',
      'MSVCP140D_2.DLL',
      'vcruntime140d_1.dll',
      'vcruntime140d_threads.dll',
      'msvcp140d_atomic_wait.dll',
      'vcruntime140_1d.dll',
      'concrt140d.dll',
      'DirectML.Debug.dll',
    ];
    for (const dbg of debugDecoys) {
      writeFileSync(join(arm64PrebuiltDir, dbg), `DBG-${dbg}`, 'utf8');
    }
    const arm64PrebuiltOut = join(work, 'arm64-prebuilt-out');
    const arm64Prebuilt = buildWindowsSpeechHelper({
      outDir: arm64PrebuiltOut,
      arch: 'arm64',
      requireWinAsr: true,
      hostPlatform: 'win32',
      hostArch: 'x64',
      env: {
        IMCODES_WIN_SPEECH_BIN_PATH: arm64PrebuiltExe,
        IMCODES_ONNXRUNTIME_WIN_DIR: mixedSdk,
        VCToolsRedistDir: join(redistRoot, '14.42.34433'),
        SystemRoot: sysRoot,
      },
    });
    expect(arm64Prebuilt).not.toBeNull();
    for (const crtDll of REQUIRED_WIN_CRT_DLLS) {
      expect(readFileSync(join(arm64PrebuiltOut, crtDll), 'utf8')).toBe(`ARM64-REDIST-${crtDll}`);
    }
    for (const dbg of debugDecoys) {
      expect(existsSync(join(arm64PrebuiltOut, dbg)), `${dbg} must not be copied`).toBe(false);
    }
    expect(existsSync(join(arm64PrebuiltOut, 'onnxruntime_providers_shared.dll'))).toBe(true);

    // stagePcAppResources also blocks suffixed debug CRT DLLs even if passed directly
    const directStageDir = join(work, 'direct-stage-dbg');
    const fakeDaemon = join(work, 'fake-imcodes.exe');
    writeFileSync(fakeDaemon, 'MZ-daemon', 'utf8');
    stagePcAppResources({
      platform: 'win32',
      nodeExePath: fakeDaemon,
      winSpeechBinPath: arm64PrebuiltExe,
      winSpeechRuntimeDlls: [
        ...arm64Prebuilt!.runtimeDlls,
        ...debugDecoys.map((dbg) => join(arm64PrebuiltDir, dbg)),
      ],
      stageDir: directStageDir,
      hostPlatform: 'darwin',
      requireWinAsr: true,
    });
    for (const dbg of debugDecoys) {
      expect(existsSync(join(directStageDir, dbg)), `${dbg} must not be staged`).toBe(false);
    }
    expect(existsSync(join(directStageDir, 'onnxruntime_providers_shared.dll'))).toBe(true);

    // ARM64 build missing arm64 redist dir MUST fail closed (never borrow x64 SDK CRTs or x64 System32)
    for (const crtDll of REQUIRED_WIN_CRT_DLLS) {
      writeFileSync(join(sysRoot, 'System32', crtDll), `SYS32-X64-${crtDll}`, 'utf8');
    }
    expect(() =>
      buildWindowsSpeechHelper({
        srcDir: arm64SrcDir,
        outDir: join(work, 'arm64-missing-redist-out'),
        arch: 'arm64',
        requireWinAsr: true,
        hostPlatform: 'win32',
        hostArch: 'x64',
        env: {
          IMCODES_ONNXRUNTIME_WIN_DIR: mixedSdk,
          SystemRoot: sysRoot,
        },
        execFn: (_cmd: string, args: string[]) => {
          if (args.includes('--build')) {
            mkdirSync(join(arm64SrcDir, 'build', 'Release'), { recursive: true });
            writeFileSync(join(arm64SrcDir, 'build', 'Release', 'imcodes-speech-win.exe'), 'MZ-arm64-bin', 'utf8');
          }
        },
      }),
    ).toThrow(/vcruntime140\.dll.*msvcp140\.dll.*--require-win-asr/);

    // P0 #3 counterexample: verify actual build-pc-app.yml dumpbin regex & $LASTEXITCODE check
    const wfYml = readFileSync('.github/workflows/build-pc-app.yml', 'utf8');
    expect(wfYml).toContain('if ($LASTEXITCODE -ne 0)');
    const dllExtractMatch = wfYml.match(/\[regex\]::Matches\(\$deps,\s*"([^"]+)"\)/);
    const familyMatch = wfYml.match(/\$dep -match "([^"]+)"/);
    expect(dllExtractMatch).not.toBeNull();
    expect(familyMatch).not.toBeNull();
    const dllExtractRe = new RegExp(dllExtractMatch![1]!.replace(/^\(\?im\)/, ''), 'gim');
    const familyRe = new RegExp(familyMatch![1]!, 'i');
    const allowedSet = new Set(REQUIRED_WIN_CRT_DLLS.map((n) => n.toLowerCase()));
    const findUnexpectedCrts = (sample: string): string[] => {
      const unexpected: string[] = [];
      for (const m of sample.matchAll(dllExtractRe)) {
        const dep = m[1]!.toLowerCase();
        if (familyRe.test(dep) && !allowedSet.has(dep)) {
          unexpected.push(dep);
        }
      }
      return unexpected;
    };
    const validSample = [
      '  Image has the following dependencies:',
      '    KERNEL32.dll',
      '    ADVAPI32.dll',
      '    api-ms-win-crt-runtime-l1-1-0.dll',
      '    vcruntime140.dll',
      '    VCRUNTIME140_1.DLL',
      '    msvcp140.dll',
      '    msvcp140_1.dll',
    ].join('\n');
    expect(findUnexpectedCrts(validSample)).toEqual([]);
    const unexpectedSample = [
      validSample,
      '    vcruntime140_threads.dll',
      '    msvcp140_atomic_wait.dll',
      '    concrt140.dll',
      '    msvcp140d_1.dll',
      '    vccorlib140.dll',
    ].join('\n');
    expect(findUnexpectedCrts(unexpectedSample)).toEqual([
      'vcruntime140_threads.dll',
      'msvcp140_atomic_wait.dll',
      'concrt140.dll',
      'msvcp140d_1.dll',
      'vccorlib140.dll',
    ]);

    // Round 3 P0 counterexample: prebuilt companion fallback must verify PE Machine against target arch
    const makeFakePe = (machine: number, tag: string): Buffer => {
      const buf = Buffer.alloc(0x80 + tag.length);
      buf[0] = 0x4d; // 'M'
      buf[1] = 0x5a; // 'Z'
      buf.writeUInt32LE(0x40, 0x3c); // e_lfanew
      buf[0x40] = 0x50; // 'P'
      buf[0x41] = 0x45; // 'E'
      buf.writeUInt16LE(machine, 0x44);
      buf.write(tag, 0x80, 'utf8');
      return buf;
    };
    const peArm64Redist = join(work, 'pe-arm64-redist');
    const peArm64Crt = join(peArm64Redist, 'arm64', 'Microsoft.VC143.CRT');
    const pePrebuiltX64Dir = join(work, 'pe-prebuilt-x64');
    const pePrebuiltArm64Dir = join(work, 'pe-prebuilt-arm64');
    mkdirSync(peArm64Crt, { recursive: true });
    mkdirSync(pePrebuiltX64Dir, { recursive: true });
    mkdirSync(pePrebuiltArm64Dir, { recursive: true });
    const pePrebuiltX64Exe = join(pePrebuiltX64Dir, 'imcodes-speech-win.exe');
    const pePrebuiltArm64Exe = join(pePrebuiltArm64Dir, 'imcodes-speech-win.exe');
    writeFileSync(pePrebuiltX64Exe, makeFakePe(0xaa64, 'arm64-helper'));
    writeFileSync(pePrebuiltArm64Exe, makeFakePe(0xaa64, 'arm64-helper'));
    for (const crtDll of REQUIRED_WIN_CRT_DLLS) {
      writeFileSync(join(peArm64Crt, crtDll), makeFakePe(0xaa64, `arm64-redist-${crtDll}`));
      writeFileSync(join(pePrebuiltX64Dir, crtDll), makeFakePe(0x8664, `x64-stale-${crtDll}`));
      writeFileSync(join(pePrebuiltArm64Dir, crtDll), makeFakePe(0xaa64, `arm64-companion-${crtDll}`));
    }
    expect(readPeMachine(join(pePrebuiltX64Dir, 'vcruntime140.dll'))).toBe(0x8664);
    expect(readPeMachine(join(peArm64Crt, 'vcruntime140.dll'))).toBe(0xaa64);
    expect(readPeMachine(join(destDir, 'vcruntime140.dll'))).toBeNull();

    // Full ARM64 redist -> all 4 outputs are 0xAA64
    const peFullOut = join(work, 'pe-arm64-full-out');
    buildWindowsSpeechHelper({
      outDir: peFullOut,
      arch: 'arm64',
      requireWinAsr: true,
      hostPlatform: 'win32',
      hostArch: 'x64',
      env: {
        IMCODES_WIN_SPEECH_BIN_PATH: pePrebuiltX64Exe,
        IMCODES_ONNXRUNTIME_WIN_DIR: mixedSdk,
        VCToolsRedistDir: peArm64Redist,
      },
    });
    for (const crtDll of REQUIRED_WIN_CRT_DLLS) {
      expect(readPeMachine(join(peFullOut, crtDll))).toBe(0xaa64);
    }

    // Partial missing ARM64 redist (only msvcp140_1.dll removed) with x64 companion in prebuiltDir MUST fail closed
    rmSync(join(peArm64Crt, 'msvcp140_1.dll'));
    expect(() =>
      buildWindowsSpeechHelper({
        outDir: join(work, 'pe-arm64-partial-fail-out'),
        arch: 'arm64',
        requireWinAsr: true,
        hostPlatform: 'win32',
        hostArch: 'x64',
        env: {
          IMCODES_WIN_SPEECH_BIN_PATH: pePrebuiltX64Exe,
          IMCODES_ONNXRUNTIME_WIN_DIR: mixedSdk,
          VCToolsRedistDir: peArm64Redist,
        },
      }),
    ).toThrow(/msvcp140_1\.dll.*--require-win-asr/);

    // Non-PE dummy file in prebuiltDir MUST also fail closed under requireWinAsr
    writeFileSync(join(pePrebuiltX64Dir, 'msvcp140_1.dll'), 'MZ-not-a-real-pe', 'utf8');
    expect(() =>
      buildWindowsSpeechHelper({
        outDir: join(work, 'pe-arm64-nonpe-fail-out'),
        arch: 'arm64',
        requireWinAsr: true,
        hostPlatform: 'win32',
        hostArch: 'x64',
        env: {
          IMCODES_WIN_SPEECH_BIN_PATH: pePrebuiltX64Exe,
          IMCODES_ONNXRUNTIME_WIN_DIR: mixedSdk,
          VCToolsRedistDir: peArm64Redist,
        },
      }),
    ).toThrow(/msvcp140_1\.dll.*--require-win-asr/);

    // Entire ARM64 redist missing with x64 companions in prebuiltDir MUST fail closed for all 4 CRTs
    expect(() =>
      buildWindowsSpeechHelper({
        outDir: join(work, 'pe-arm64-all-missing-out'),
        arch: 'arm64',
        requireWinAsr: true,
        hostPlatform: 'win32',
        hostArch: 'x64',
        env: {
          IMCODES_WIN_SPEECH_BIN_PATH: pePrebuiltX64Exe,
          IMCODES_ONNXRUNTIME_WIN_DIR: mixedSdk,
        },
      }),
    ).toThrow(/vcruntime140\.dll.*vcruntime140_1\.dll.*msvcp140\.dll.*msvcp140_1\.dll.*--require-win-asr/);

    // Same-arch ARM64 companion in prebuiltDir fills the missing msvcp140_1.dll cleanly
    const peCompanionOut = join(work, 'pe-arm64-companion-out');
    buildWindowsSpeechHelper({
      outDir: peCompanionOut,
      arch: 'arm64',
      requireWinAsr: true,
      hostPlatform: 'win32',
      hostArch: 'x64',
      env: {
        IMCODES_WIN_SPEECH_BIN_PATH: pePrebuiltArm64Exe,
        IMCODES_ONNXRUNTIME_WIN_DIR: mixedSdk,
        VCToolsRedistDir: peArm64Redist,
      },
    });
    for (const crtDll of REQUIRED_WIN_CRT_DLLS) {
      expect(readPeMachine(join(peCompanionOut, crtDll))).toBe(0xaa64);
    }

    // Official ARM64EC (0xA641) companion is accepted for arm64 target and rejected for x64 target
    const peArm64EcDir = join(work, 'pe-arm64ec-dir');
    mkdirSync(peArm64EcDir, { recursive: true });
    const peArm64EcExe = join(peArm64EcDir, 'imcodes-speech-win.exe');
    writeFileSync(peArm64EcExe, makeFakePe(0xaa64, 'arm64-helper'));
    for (const crtDll of REQUIRED_WIN_CRT_DLLS) {
      writeFileSync(join(peArm64EcDir, crtDll), makeFakePe(0xa641, `arm64ec-${crtDll}`));
    }
    const peArm64EcOut = join(work, 'pe-arm64ec-out');
    buildWindowsSpeechHelper({
      outDir: peArm64EcOut,
      arch: 'arm64',
      requireWinAsr: true,
      hostPlatform: 'win32',
      hostArch: 'x64',
      env: {
        IMCODES_WIN_SPEECH_BIN_PATH: peArm64EcExe,
        IMCODES_ONNXRUNTIME_WIN_DIR: mixedSdk,
        VCToolsRedistDir: peArm64Redist,
      },
    });
    expect(readPeMachine(join(peArm64EcOut, 'msvcp140_1.dll'))).toBe(0xa641);

    // Mismatched 0x8664 placed in redist dir does NOT occupy the name; falls through to valid 0xAA64 companion
    writeFileSync(join(peArm64Crt, 'msvcp140_1.dll'), makeFakePe(0x8664, 'bad-x64-in-arm64-redist'));
    const peFallthroughOut = join(work, 'pe-arm64-fallthrough-out');
    buildWindowsSpeechHelper({
      outDir: peFallthroughOut,
      arch: 'arm64',
      requireWinAsr: true,
      hostPlatform: 'win32',
      hostArch: 'x64',
      env: {
        IMCODES_WIN_SPEECH_BIN_PATH: pePrebuiltArm64Exe,
        IMCODES_ONNXRUNTIME_WIN_DIR: mixedSdk,
        VCToolsRedistDir: peArm64Redist,
      },
    });
    expect(readPeMachine(join(peFallthroughOut, 'msvcp140_1.dll'))).toBe(0xaa64);

    // Symmetric x64 guard: ARM64 companion in prebuiltDir is rejected for x64 target
    const peX64Sdk = join(work, 'pe-x64-sdk');
    mkdirSync(join(peX64Sdk, 'build', 'native', 'include'), { recursive: true });
    mkdirSync(join(peX64Sdk, 'runtimes', 'win-x64', 'native'), { recursive: true });
    mkdirSync(join(peX64Sdk, 'bin', 'x64-win'), { recursive: true });
    writeFileSync(join(peX64Sdk, 'build', 'native', 'include', 'onnxruntime_cxx_api.h'), '// ort\n', 'utf8');
    writeFileSync(join(peX64Sdk, 'build', 'native', 'include', 'dml_provider_factory.h'), '// dml\n', 'utf8');
    writeFileSync(join(peX64Sdk, 'runtimes', 'win-x64', 'native', 'onnxruntime.lib'), 'LIB-x64', 'utf8');
    writeFileSync(join(peX64Sdk, 'runtimes', 'win-x64', 'native', 'onnxruntime.dll'), 'MZ-x64-ort', 'utf8');
    writeFileSync(join(peX64Sdk, 'bin', 'x64-win', 'DirectML.dll'), 'MZ-x64-dml', 'utf8');
    expect(() =>
      buildWindowsSpeechHelper({
        outDir: join(work, 'pe-x64-reject-arm64-out'),
        arch: 'x64',
        requireWinAsr: true,
        hostPlatform: 'linux',
        hostArch: 'x64',
        env: {
          IMCODES_WIN_SPEECH_BIN_PATH: pePrebuiltArm64Exe,
          IMCODES_ONNXRUNTIME_WIN_DIR: peX64Sdk,
        },
      }),
    ).toThrow(/vcruntime140\.dll.*msvcp140_1\.dll.*--require-win-asr/);
  });

  it('builds elevated macOS .pkg with localSystem domain, non-fatal anonymous edge postinstall, and latest-mac.yml updater parity', () => {
    const work = makeTempDir();
    const outDir = join(work, 'release');
    const appPath = join(work, 'IM.codes.app');
    const edgeApp = join(work, 'IM.codes Node.app');
    mkdirSync(join(appPath, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(appPath, 'Contents', 'Info.plist'), '<plist/>', 'utf8');
    mkdirSync(join(edgeApp, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(edgeApp, 'Contents', 'MacOS', 'imcodes-node-macos'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    // 1. Distribution XML enforces localSystem elevation
    const distXml = renderMacosPcAppDistributionXml({
      version: '0.1.50',
      arch: 'universal',
      componentPkgFilename: 'imcodes-pc-app-universal.component.pkg',
    });
    expect(distXml).toContain('<domains enable_localSystem="true" enable_currentUserHome="false"/>');
    expect(distXml).toContain('hostArchitectures="arm64,x86_64"');
    expect(distXml).toContain('imcodes-pc-app-universal.component.pkg');

    // 2. Stage-only pkg emits IM.codes.app, IM.codes Node.app, locale-servers.ini, and postinstall
    const stagedPkg = buildMacosPcAppPkg({
      appPath,
      version: '0.1.50',
      arch: 'universal',
      outDir,
      edgeNodeApp: edgeApp,
      requireEdgeNode: true,
      verifyBundleSignature: false,
      emitStageOnly: true,
      env: {
        IMCODES_LOCALE_DEFAULT_SERVERS: JSON.stringify([{ url: 'https://app.imcodes.cn', locales: ['zh'] }]),
      },
    });
    expect(stagedPkg.hasEdgeNode).toBe(true);
    expect(() =>
      buildMacosPcAppPkg({
        appPath,
        version: '0.1.50',
        arch: 'universal',
        outDir: join(work, 'bad-edge-sign-out'),
        edgeNodeApp: edgeApp,
        hostPlatform: 'darwin',
        emitStageOnly: true,
        execFn: (cmd: string, args: string[] = []) => {
          if (cmd === '/usr/bin/ditto') cpSync(args[0]!, args[1]!, { recursive: true });
          if (cmd === 'codesign') throw new Error('codesign verification failed');
          return '';
        },
      }),
    ).toThrow(/codesign verification failed/);
    expect(existsSync(join(stagedPkg.appRoot, 'Applications', 'IM.codes.app', 'Contents', 'Info.plist'))).toBe(true);
    expect(existsSync(join(stagedPkg.scriptsDir, 'postinstall'))).toBe(true);
    const iniText = readFileSync(join(stagedPkg.scriptsDir, 'controlled-node', 'locale-servers.ini'), 'utf8');
    expect(iniText).toContain('default=https://app.im.codes');
    expect(iniText).toContain('zh=https://app.imcodes.cn');
    expect(iniText).toContain('zh-hans=https://app.imcodes.cn');

    // 3. Execute real postinstall script with mock edge binary for zh-Hans-CN, en-US, and non-fatal offline failure
    const scriptRunDir = join(work, 'postinstall-run');
    const mockBinDir = join(work, 'mock-bin');
    const argsLog = join(work, 'edge-args.log');
    mkdirSync(join(scriptRunDir, 'controlled-node'), { recursive: true });
    mkdirSync(mockBinDir, { recursive: true });
    writeFileSync(join(scriptRunDir, 'postinstall'), renderMacosPcAppPostinstallScript(), { mode: 0o755 });
    writeLocaleServersIni({
      env: { IMCODES_LOCALE_DEFAULT_SERVERS: JSON.stringify([{ url: 'https://app.imcodes.cn', locales: ['zh'] }]) },
      outFile: join(scriptRunDir, 'controlled-node', 'locale-servers.ini'),
    });
    writeFileSync(
      join(scriptRunDir, 'controlled-node', 'imcodes-edge-macos'),
      `#!/bin/sh\nprintf '%s|%s\\n' "\${IMCODES_SKIP_POST_INSTALL_ONBOARDING:-}" "$*" >> "${argsLog}"\nif [ "\${MOCK_EDGE_FAIL:-0}" = "1" ]; then exit 42; fi\nexit 0\n`,
      { mode: 0o755 },
    );

    const isoEmpty = join(work, 'iso-empty');
    mkdirSync(isoEmpty, { recursive: true });
    const runPostinstall = (lang: string, fail = false, isoRoot = isoEmpty) => {
      const res = spawnSync('/bin/sh', [join(scriptRunDir, 'postinstall')], {
        env: {
          PATH: `${mockBinDir}:/usr/bin:/bin`,
          LC_ALL: `${lang}.UTF-8`,
          LANG: `${lang}.UTF-8`,
          IMCODES_ISOLATED_ROOT: isoRoot,
          MOCK_EDGE_FAIL: fail ? '1' : '0',
        },
        encoding: 'utf8',
      });
      expect(res.status, res.stderr).toBe(0);
    };

    runPostinstall('zh_CN');
    runPostinstall('en_US');
    runPostinstall('zh_CN', true);
    const logged = readFileSync(argsLog, 'utf8').trim().split('\n');
    expect(logged).toEqual([
      '1|install --anonymous --server-url https://app.imcodes.cn --with-remote-desktop --json',
      '1|install --anonymous --server-url https://app.im.codes --with-remote-desktop --json',
      '1|install --anonymous --server-url https://app.imcodes.cn --with-remote-desktop --json',
    ]);

    // 3b. Pre-existing credential.json in Rust root (/etc/imcodes/node) or legacy paths MUST skip invoking Edge entirely
    for (const relCredPath of [
      'etc/imcodes/node/credential.json',
      'Library/Application Support/imcodes-node/credential.json',
      'Library/Application Support/IM.codes/node/credential.json',
    ]) {
      const boundIso = join(work, `iso-bound-${relCredPath.replace(/[^a-z0-9]/giu, '_')}`);
      const credFile = join(boundIso, relCredPath);
      mkdirSync(join(credFile, '..'), { recursive: true });
      writeFileSync(credFile, '{"nodeId":"existing-bound-node"}\n', 'utf8');
      const countBefore = readFileSync(argsLog, 'utf8').trim().split('\n').length;
      runPostinstall('zh_CN', false, boundIso);
      const countAfter = readFileSync(argsLog, 'utf8').trim().split('\n').length;
      expect(countAfter, `edge must not run when ${relCredPath} exists`).toBe(countBefore);
    }

    // 3c. Bounded timeout counterexample: periodically printing hanging child is terminated at wall-clock deadline and postinstall still exits 0
    const hangDir = join(work, 'postinstall-hang');
    const hangPidFile = join(work, 'hang-child.pid');
    mkdirSync(join(hangDir, 'controlled-node'), { recursive: true });
    writeFileSync(join(hangDir, 'postinstall'), renderMacosPcAppPostinstallScript(), { mode: 0o755 });
    writeFileSync(
      join(hangDir, 'controlled-node', 'imcodes-edge-macos'),
      `#!/bin/sh\necho $$ > "${hangPidFile}"\ni=0\nwhile [ "$i" -lt 150 ]; do\n  echo "periodic-output-$i"\n  i=$((i + 1))\n  sleep 0.2\ndone\nexit 0\n`,
      { mode: 0o755 },
    );
    const t0 = Date.now();
    const hangRes = spawnSync('/bin/sh', [join(hangDir, 'postinstall')], {
      env: {
        PATH: `${mockBinDir}:/usr/bin:/bin`,
        LC_ALL: 'en_US.UTF-8',
        IMCODES_ISOLATED_ROOT: isoEmpty,
        IMCODES_PKG_EDGE_TIMEOUT_SEC: '1',
      },
      encoding: 'utf8',
      timeout: 15000,
    });
    const elapsedMs = Date.now() - t0;
    expect(hangRes.status, hangRes.stderr).toBe(0);
    expect(elapsedMs).toBeLessThan(10_000);
    const hungPid = Number(readFileSync(hangPidFile, 'utf8').trim());
    expect(Number.isInteger(hungPid) && hungPid > 0).toBe(true);
    expect(() => process.kill(hungPid, 0)).toThrow();

    // 3d. Timeout after writing credential.json but before service registration keeps pending marker,
    //     resumes service registration on next run preserving credential.json byte-for-byte, and skips afterwards.
    const resumeDir = join(work, 'postinstall-resume');
    const resumeIso = join(work, 'iso-resume');
    const resumeCred = join(resumeIso, 'etc', 'imcodes', 'node', 'credential.json');
    const resumeSvc = join(resumeIso, 'var', 'service-registered.flag');
    const resumePending = join(resumeIso, 'Library', 'Application Support', 'IM.codes', 'pc-app', 'edge-install.pending');
    const resumeCallsLog = join(work, 'resume-calls.log');
    mkdirSync(join(resumeDir, 'controlled-node'), { recursive: true });
    writeFileSync(join(resumeDir, 'postinstall'), renderMacosPcAppPostinstallScript(), { mode: 0o755 });
    writeFileSync(
      join(resumeDir, 'controlled-node', 'imcodes-edge-macos'),
      `#!/bin/sh
echo "call" >> "${resumeCallsLog}"
CRED="${resumeCred}"
SVC="${resumeSvc}"
if [ ! -f "$CRED" ]; then
  mkdir -p "$(dirname "$CRED")"
  printf '{"nodeId":"anon-resume-node","token":"exact-secret-bytes-123"}\\n' > "$CRED"
  i=0
  while [ "$i" -lt 150 ]; do
    echo "rd-hang-$i"
    i=$((i + 1))
    sleep 0.2
  done
  exit 0
fi
mkdir -p "$(dirname "$SVC")"
printf 'registered\\n' > "$SVC"
exit 0
`,
      { mode: 0o755 },
    );

    const runResumePostinstall = () =>
      spawnSync('/bin/sh', [join(resumeDir, 'postinstall')], {
        env: {
          PATH: `${mockBinDir}:/usr/bin:/bin`,
          LC_ALL: 'en_US.UTF-8',
          IMCODES_ISOLATED_ROOT: resumeIso,
          IMCODES_PKG_EDGE_TIMEOUT_SEC: '1',
        },
        encoding: 'utf8',
        timeout: 15000,
      });

    const r1 = runResumePostinstall();
    expect(r1.status, r1.stderr).toBe(0);
    expect(existsSync(resumeCred)).toBe(true);
    expect(existsSync(resumeSvc)).toBe(false);
    expect(existsSync(resumePending)).toBe(true);
    const credBytesAfterR1 = readFileSync(resumeCred);

    const r2 = runResumePostinstall();
    expect(r2.status, r2.stderr).toBe(0);
    expect(existsSync(resumeSvc)).toBe(true);
    expect(readFileSync(resumeCred)).toEqual(credBytesAfterR1);
    expect(existsSync(resumePending)).toBe(false);

    const r3 = runResumePostinstall();
    expect(r3.status, r3.stderr).toBe(0);
    expect(readFileSync(resumeCallsLog, 'utf8').trim().split('\n')).toHaveLength(2);

    // 3e. Existing credential.json paired with untrusted pending markers (0666 file, 0775 dir, or symlink) MUST skip Edge
    for (const badCase of ['world-writable-file', 'group-writable-dir', 'symlink-file'] as const) {
      const untrustedIso = join(work, `iso-untrusted-${badCase}`);
      const untrustedCred = join(untrustedIso, 'etc', 'imcodes', 'node', 'credential.json');
      const untrustedAppSup = join(untrustedIso, 'Library', 'Application Support');
      const untrustedImcodesDir = join(untrustedAppSup, 'IM.codes');
      const untrustedStateDir = join(untrustedImcodesDir, 'pc-app');
      const untrustedMarker = join(untrustedStateDir, 'edge-install.pending');
      mkdirSync(join(untrustedCred, '..'), { recursive: true });
      writeFileSync(untrustedCred, '{"nodeId":"bound-existing"}\n', 'utf8');
      mkdirSync(untrustedStateDir, { recursive: true });
      chmodSync(untrustedAppSup, 0o755);
      chmodSync(untrustedImcodesDir, 0o755);
      if (badCase === 'world-writable-file') {
        chmodSync(untrustedStateDir, 0o755);
        writeFileSync(untrustedMarker, 'pending\n', 'utf8');
        chmodSync(untrustedMarker, 0o666);
      } else if (badCase === 'group-writable-dir') {
        chmodSync(untrustedStateDir, 0o775);
        writeFileSync(untrustedMarker, 'pending\n', 'utf8');
        chmodSync(untrustedMarker, 0o644);
      } else {
        chmodSync(untrustedStateDir, 0o755);
        const decoy = join(work, `decoy-${badCase}`);
        writeFileSync(decoy, 'pending\n', 'utf8');
        symlinkSync(decoy, untrustedMarker);
      }
      const callsBeforeUntrusted = readFileSync(resumeCallsLog, 'utf8').trim().split('\n').length;
      const uRes = spawnSync('/bin/sh', [join(resumeDir, 'postinstall')], {
        env: {
          PATH: `${mockBinDir}:/usr/bin:/bin`,
          LC_ALL: 'en_US.UTF-8',
          IMCODES_ISOLATED_ROOT: untrustedIso,
        },
        encoding: 'utf8',
        timeout: 10000,
      });
      expect(uRes.status, uRes.stderr).toBe(0);
      expect(readFileSync(resumeCallsLog, 'utf8').trim().split('\n')).toHaveLength(callsBeforeUntrusted);
    }

    // 3f. Clean host where pending marker cannot be written (read-only parent or symlink path) MUST skip launching Edge
    for (const writeFailCase of ['readonly-parent', 'symlink-target'] as const) {
      const failWriteIso = join(work, `iso-write-fail-${writeFailCase}`);
      const failImcodesDir = join(failWriteIso, 'Library', 'Application Support', 'IM.codes');
      const callsBeforeFailWrite = readFileSync(resumeCallsLog, 'utf8').trim().split('\n').length;
      if (writeFailCase === 'readonly-parent') {
        mkdirSync(failImcodesDir, { recursive: true });
        chmodSync(join(failWriteIso, 'Library', 'Application Support'), 0o755);
        chmodSync(failImcodesDir, 0o555);
      } else {
        const failStateDir = join(failImcodesDir, 'pc-app');
        mkdirSync(failStateDir, { recursive: true });
        chmodSync(join(failWriteIso, 'Library', 'Application Support'), 0o755);
        chmodSync(failImcodesDir, 0o755);
        chmodSync(failStateDir, 0o755);
        const linkTarget = join(work, 'write-fail-decoy');
        writeFileSync(linkTarget, '', 'utf8');
        symlinkSync(linkTarget, join(failStateDir, 'edge-install.pending'));
      }
      const wfRes = spawnSync('/bin/sh', [join(resumeDir, 'postinstall')], {
        env: {
          PATH: `${mockBinDir}:/usr/bin:/bin`,
          LC_ALL: 'en_US.UTF-8',
          IMCODES_ISOLATED_ROOT: failWriteIso,
        },
        encoding: 'utf8',
        timeout: 10000,
      });
      if (writeFailCase === 'readonly-parent') {
        chmodSync(failImcodesDir, 0o755);
      }
      expect(wfRes.status, wfRes.stderr).toBe(0);
      expect(readFileSync(resumeCallsLog, 'utf8').trim().split('\n')).toHaveLength(callsBeforeFailWrite);
    }

    // 3g. Without credential.json, pre-existing untrusted pending markers or parent dirs MUST fail closed
    //     BEFORE touching/chmodding/truncating the entry or invoking Edge; trusted pre-existing marker retries cleanly.
    for (const noCredCase of [
      'world-writable-file',
      'group-writable-file',
      'symlink-file',
      'group-writable-state-dir',
      'dangling-app-support-symlink',
    ] as const) {
      const ncIso = join(work, `iso-nocred-untrusted-${noCredCase}`);
      const ncAppSup = join(ncIso, 'Library', 'Application Support');
      const ncImcodesDir = join(ncAppSup, 'IM.codes');
      const ncStateDir = join(ncImcodesDir, 'pc-app');
      const ncMarker = join(ncStateDir, 'edge-install.pending');
      const callsBeforeNc = readFileSync(resumeCallsLog, 'utf8').trim().split('\n').length;

      if (noCredCase === 'dangling-app-support-symlink') {
        mkdirSync(join(ncIso, 'Library'), { recursive: true });
        chmodSync(join(ncIso, 'Library'), 0o755);
        symlinkSync(join(work, 'nonexistent-app-support-target'), ncAppSup);
      } else {
        mkdirSync(ncStateDir, { recursive: true });
        chmodSync(ncAppSup, 0o755);
        chmodSync(ncImcodesDir, 0o755);
        if (noCredCase === 'world-writable-file') {
          chmodSync(ncStateDir, 0o755);
          writeFileSync(ncMarker, 'untouched-0666\n', 'utf8');
          chmodSync(ncMarker, 0o666);
        } else if (noCredCase === 'group-writable-file') {
          chmodSync(ncStateDir, 0o755);
          writeFileSync(ncMarker, 'untouched-0664\n', 'utf8');
          chmodSync(ncMarker, 0o664);
        } else if (noCredCase === 'symlink-file') {
          chmodSync(ncStateDir, 0o755);
          const ncDecoy = join(work, `nc-decoy-${noCredCase}`);
          writeFileSync(ncDecoy, 'untouched-link\n', 'utf8');
          symlinkSync(ncDecoy, ncMarker);
        } else {
          chmodSync(ncStateDir, 0o775);
          writeFileSync(ncMarker, 'untouched-dir\n', 'utf8');
          chmodSync(ncMarker, 0o644);
        }
      }

      const ncRes = spawnSync('/bin/sh', [join(resumeDir, 'postinstall')], {
        env: {
          PATH: `${mockBinDir}:/usr/bin:/bin`,
          LC_ALL: 'en_US.UTF-8',
          IMCODES_ISOLATED_ROOT: ncIso,
        },
        encoding: 'utf8',
        timeout: 10000,
      });
      expect(ncRes.status, `${noCredCase}: ${ncRes.stderr}`).toBe(0);
      expect(readFileSync(resumeCallsLog, 'utf8').trim().split('\n'), noCredCase).toHaveLength(callsBeforeNc);

      if (noCredCase === 'world-writable-file') {
        expect(readFileSync(ncMarker, 'utf8')).toBe('untouched-0666\n');
        expect(lstatSync(ncMarker).mode & 0o777).toBe(0o666);
      } else if (noCredCase === 'group-writable-file') {
        expect(readFileSync(ncMarker, 'utf8')).toBe('untouched-0664\n');
        expect(lstatSync(ncMarker).mode & 0o777).toBe(0o664);
      } else if (noCredCase === 'symlink-file') {
        expect(lstatSync(ncMarker).isSymbolicLink()).toBe(true);
      } else if (noCredCase === 'group-writable-state-dir') {
        expect(lstatSync(ncStateDir).mode & 0o777).toBe(0o775);
        expect(readFileSync(ncMarker, 'utf8')).toBe('untouched-dir\n');
      } else if (noCredCase === 'dangling-app-support-symlink') {
        expect(lstatSync(ncAppSup).isSymbolicLink()).toBe(true);
      }
    }

    // Trusted pre-existing marker WITHOUT credential.json proceeds to retry and clears the marker on exit 0.
    const ncTrustedIso = join(work, 'iso-nocred-trusted');
    const ncTrustedAppSup = join(ncTrustedIso, 'Library', 'Application Support');
    const ncTrustedImcodesDir = join(ncTrustedAppSup, 'IM.codes');
    const ncTrustedStateDir = join(ncTrustedImcodesDir, 'pc-app');
    const ncTrustedMarker = join(ncTrustedStateDir, 'edge-install.pending');
    const ncTrustedCallsLog = join(work, 'nc-trusted-calls.log');
    const ncTrustedDir = join(work, 'postinstall-nc-trusted');
    mkdirSync(join(ncTrustedDir, 'controlled-node'), { recursive: true });
    writeFileSync(join(ncTrustedDir, 'postinstall'), renderMacosPcAppPostinstallScript(), { mode: 0o755 });
    writeFileSync(
      join(ncTrustedDir, 'controlled-node', 'imcodes-edge-macos'),
      `#!/bin/sh\necho call >> "${ncTrustedCallsLog}"\nexit 0\n`,
      { mode: 0o755 },
    );
    mkdirSync(ncTrustedStateDir, { recursive: true });
    chmodSync(ncTrustedAppSup, 0o755);
    chmodSync(ncTrustedImcodesDir, 0o755);
    chmodSync(ncTrustedStateDir, 0o755);
    writeFileSync(ncTrustedMarker, 'pending\n', 'utf8');
    chmodSync(ncTrustedMarker, 0o644);
    const ncTrustedRes = spawnSync('/bin/sh', [join(ncTrustedDir, 'postinstall')], {
      env: {
        PATH: `${mockBinDir}:/usr/bin:/bin`,
        LC_ALL: 'en_US.UTF-8',
        IMCODES_ISOLATED_ROOT: ncTrustedIso,
      },
      encoding: 'utf8',
      timeout: 10000,
    });
    expect(ncTrustedRes.status, ncTrustedRes.stderr).toBe(0);
    expect(readFileSync(ncTrustedCallsLog, 'utf8').trim().split('\n')).toHaveLength(1);
    expect(existsSync(ncTrustedMarker)).toBe(false);

    // 4. Mocked macOS pkgbuild + productbuild + sign + notarize + latest-mac.yml keeps .zip and appends .pkg
    mkdirSync(outDir, { recursive: true });
    const latestYamlPath = join(outDir, 'latest-mac.yml');
    writeFileSync(
      latestYamlPath,
      [
        'version: 0.1.50',
        'files:',
        '  - url: IM.codes-0.1.50-universal.zip',
        '    sha512: zipsha',
        '    size: 123',
        '  - url: IM.codes-0.1.50-universal.dmg',
        '    sha512: dmgsha',
        '    size: 456',
        'path: IM.codes-0.1.50-universal.zip',
        'sha512: zipsha',
      ].join('\n'),
      'utf8',
    );
    const execCalls: Array<{ cmd: string; args: string[] }> = [];
    const signCalls: string[] = [];
    const notaryCalls: string[] = [];
    const pkgBuilt = buildMacosPcAppPkg({
      appPath,
      version: '0.1.50',
      arch: 'universal',
      outDir,
      edgeNodeApp: edgeApp,
      requireEdgeNode: true,
      requireSign: true,
      requireNotarize: true,
      hostPlatform: 'darwin',
      env: {
        IMCODES_MACOS_INSTALLER_SIGNING_IDENTITY: 'B'.repeat(40),
        IMCODES_MACOS_NOTARY_KEY_PATH: '/tmp/notary.p8',
        IMCODES_MACOS_NOTARY_KEY_ID: 'KEYID',
        IMCODES_MACOS_NOTARY_ISSUER: 'ISSUER',
      },
      execFn: (cmd: string, args: string[]) => {
        execCalls.push({ cmd, args });
        if (cmd === '/usr/bin/pkgbuild' && args[0] === '--analyze') {
          writeFileSync(args[3]!, '<plist><array><dict><key>BundleIsRelocatable</key><true/></dict></array></plist>');
        } else if (cmd === '/usr/bin/pkgbuild') {
          writeFileSync(args[args.length - 1]!, 'component-pkg');
        } else if (cmd === '/usr/bin/productbuild') {
          writeFileSync(args[args.length - 1]!, 'final-product-pkg-bytes');
        }
        return '';
      },
      signInstallerPackageFn: (input: { pkgPath: string }) => {
        signCalls.push(input.pkgPath);
        return { pkgPath: input.pkgPath, signatureReport: 'signed' };
      },
      notarizeAndStapleFn: (input: { artifactPath: string }) => {
        notaryCalls.push(input.artifactPath);
        return { notarized: true };
      },
    });
    expect(pkgBuilt.signed).toBe(true);
    expect(pkgBuilt.notarized).toBe(true);
    expect(pkgBuilt.pkgPath).toBe(join(outDir, 'IM.codes-0.1.50-universal.pkg'));
    expect(signCalls).toEqual([pkgBuilt.pkgPath]);
    expect(notaryCalls).toEqual([pkgBuilt.pkgPath]);
    expect(execCalls.some((c) => c.cmd === 'codesign' && c.args.includes('--strict'))).toBe(true);
    expect(execCalls.some((c) => c.cmd === '/usr/bin/pkgbuild' && c.args.includes('--component-plist'))).toBe(true);

    const updatedYaml = parseYaml(readFileSync(latestYamlPath, 'utf8')) as {
      path: string;
      files: Array<{ url: string; sha512: string; size: number }>;
    };
    expect(updatedYaml.path).toBe('IM.codes-0.1.50-universal.zip');
    expect(updatedYaml.files.map((f) => f.url)).toEqual([
      'IM.codes-0.1.50-universal.zip',
      'IM.codes-0.1.50-universal.dmg',
      'IM.codes-0.1.50-universal.pkg',
    ]);
    const pkgFileEntry = updatedYaml.files.find((f) => f.url === 'IM.codes-0.1.50-universal.pkg')!;
    expect(pkgFileEntry.size).toBe(Buffer.byteLength('final-product-pkg-bytes'));
    expect(pkgFileEntry.sha512).toBe(createHash('sha512').update('final-product-pkg-bytes').digest('base64'));
    expect(updateMacosLatestYamlWithPkg({ outDir: join(work, 'missing-dir'), pkgPath: pkgBuilt.pkgPath })).toBeNull();
  });

  it('stages and verifies Windows controlled-node edge exe + locale-servers.ini and verifies R2 manifest SHA-256 download', async () => {
    const work = makeTempDir();
    const daemonExe = join(work, 'imcodes.exe');
    const edgeExe = join(work, 'imcodes-edge.exe');
    const stageDir = join(work, 'stage');
    const winUnpacked = join(work, 'win-unpacked');
    writeFileSync(daemonExe, 'MZ-daemon');
    writeFileSync(edgeExe, 'MZ-edge-controlled');

    expect(() =>
      stagePcAppResources({
        platform: 'win32',
        nodeExePath: daemonExe,
        requireEdgeNode: true,
        stageDir,
        hostPlatform: 'linux',
      }),
    ).toThrow(/--require-edge-node/);

    const staged = stagePcAppResources({
      platform: 'win32',
      nodeExePath: daemonExe,
      edgeNodeExePath: edgeExe,
      requireEdgeNode: true,
      stageDir,
      hostPlatform: 'linux',
      env: { IMCODES_LOCALE_DEFAULT_SERVERS: JSON.stringify([{ url: 'https://app.imcodes.cn', locales: ['zh'] }]) },
    });
    expect(staged.installEdgePs1).toBeTruthy();
    expect(existsSync(staged.edgeNodeExePath!)).toBe(true);
    expect(existsSync(staged.localeServersIni!)).toBe(true);
    expect(existsSync(staged.installEdgePs1!)).toBe(true);

    const ps1Text = renderWindowsEdgeInstallPs1();
    expect(ps1Text).toContain('WaitForExit($TimeoutMs)');
    expect(ps1Text).toContain('RedirectStandardOutput');
    expect(ps1Text).toContain('RedirectStandardError');
    expect(ps1Text).toContain('taskkill /PID');
    expect(ps1Text).toContain('exit 124');
    expect(ps1Text).toContain("IMCODES_SKIP_POST_INSTALL_ONBOARDING = '1'");
    expect(ps1Text).toContain('OpenBaseKey');
    expect(ps1Text).toContain('LocalMachine');
    expect(ps1Text).toContain('Registry64');
    expect(ps1Text).toContain('Registry32');
    expect(ps1Text).toContain('EdgeInstallPending');
    expect(ps1Text).toContain('Test-NoReparsePoint');
    expect(ps1Text).toContain('Write-PendingMarker');
    expect(ps1Text).toContain('Clear-PendingMarker');
    expect(ps1Text).not.toContain('IMCODES_ISOLATED_ROOT');
    expect(ps1Text).not.toContain('imcodes-pc-app');

    mkdirSync(join(winUnpacked, 'resources', 'controlled-node'), { recursive: true });
    writeFileSync(join(winUnpacked, 'IM.codes.exe'), 'MZ-shell');
    writeFileSync(join(winUnpacked, 'resources', 'imcodes.exe'), 'MZ-daemon');
    expect(() => verifyPackagedWindowsDir(winUnpacked, { requireEdgeNode: true })).toThrow(/--require-edge-node/);

    cpSync(staged.edgeNodeExePath!, join(winUnpacked, 'resources', 'controlled-node', 'imcodes-edge.exe'));
    cpSync(staged.localeServersIni!, join(winUnpacked, 'resources', 'controlled-node', 'locale-servers.ini'));
    expect(() => verifyPackagedWindowsDir(winUnpacked, { requireEdgeNode: true })).toThrow(/install-edge\.ps1 missing/);

    cpSync(staged.installEdgePs1!, join(winUnpacked, 'resources', 'controlled-node', 'install-edge.ps1'));
    const verifyArgs: string[][] = [];
    const verified = verifyPackagedWindowsDir(winUnpacked, {
      requireEdgeNode: true,
      expectedSignerSha256: 'c'.repeat(64),
      env: { ...process.env, SystemRoot: 'C:\\Windows' },
      execFn: (_cmd: string, args: string[]) => {
        verifyArgs.push(args);
        return '';
      },
    });
    expect(verified.bundledEdgePresent).toBe(true);
    expect(verified.bundledEdgePs1).toBe(join(winUnpacked, 'resources', 'controlled-node', 'install-edge.ps1'));
    expect(verifyArgs.some((a) => a.some((part) => part.includes('imcodes-edge.exe')))).toBe(true);

    // Bounded fixed-deadline & pending-recovery execution tests of install-edge.ps1 when pwsh is available (CI / Windows)
    const pwsh = findPowerShell();
    if (pwsh) {
      const runInstallEdgePs1 = (edgeExe: string, stateDir: string, timeoutMs: number) =>
        runPowerShell(
          pwsh,
          `& "${staged.installEdgePs1!}" -EdgeExe "${edgeExe}" -ServerUrl "https://app.im.codes" -TimeoutMs ${timeoutMs} -TestStateDir "${stateDir}"\nif (-not $? -and $LASTEXITCODE -eq 0) { exit 1 }\nexit $LASTEXITCODE`,
        );

      const psIsoRoot = join(work, 'ps-iso-hang');
      const psPidFile = join(work, 'ps-noisy-edge.pid');
      const noisyStub = join(work, 'noisy-edge.sh');
      writeFileSync(
        noisyStub,
        `#!/bin/sh\necho $$ > "${psPidFile}"\ni=0\nwhile [ "$i" -lt 150 ]; do\n  echo "noisy-edge-tick-$i"\n  i=$((i + 1))\n  sleep 0.15\ndone\nexit 0\n`,
        { mode: 0o755 },
      );
      const tPs0 = Date.now();
      const psRun = runInstallEdgePs1(noisyStub, psIsoRoot, 800);
      const psElapsedMs = Date.now() - tPs0;
      expect(psRun.status).toBe(124);
      expect(psElapsedMs).toBeLessThan(10_000);
      expect(psRun.stdout).toContain('timed out after 800ms');
      expect(psRun.stdout).toContain('noisy-edge-tick-');
      const psHungPid = Number(readFileSync(psPidFile, 'utf8').trim());
      expect(Number.isInteger(psHungPid) && psHungPid > 0).toBe(true);
      expect(() => process.kill(psHungPid, 0)).toThrow();

      // Existing credential paired with an untrusted ProgramData pending file MUST skip Edge completely
      const psBoundIso = join(work, 'ps-iso-bound');
      const psBoundCred = join(psBoundIso, 'ProgramData', 'imcodes-node', 'credential.json');
      const psUntrustedFile = join(psBoundIso, 'ProgramData', 'imcodes-pc-app', 'edge-install.pending');
      const psSkipLog = join(work, 'ps-skip.log');
      const psSkipStub = join(work, 'ps-skip-stub.sh');
      mkdirSync(join(psBoundCred, '..'), { recursive: true });
      writeFileSync(psBoundCred, '{"nodeId":"win-bound"}\n', 'utf8');
      mkdirSync(join(psUntrustedFile, '..'), { recursive: true });
      writeFileSync(psUntrustedFile, '1\n', 'utf8');
      writeFileSync(psSkipStub, `#!/bin/sh\necho called >> "${psSkipLog}"\nexit 0\n`, { mode: 0o755 });
      const skipRun = runInstallEdgePs1(psSkipStub, psBoundIso, 2000);
      expect(skipRun.status).toBe(0);
      expect(existsSync(psSkipLog)).toBe(false);

      // Failure to persist pending marker MUST abort BEFORE launching Edge
      const psWriteFailIso = join(work, 'ps-iso-write-fail');
      const psWriteFailProtected = join(psWriteFailIso, 'protected-hklm');
      mkdirSync(psWriteFailProtected, { recursive: true });
      chmodSync(psWriteFailProtected, 0o555);
      const writeFailRun = runInstallEdgePs1(psSkipStub, psWriteFailIso, 2000);
      chmodSync(psWriteFailProtected, 0o755);
      expect(writeFailRun.status).toBe(1);
      expect(existsSync(psSkipLog)).toBe(false);

      // Resume-after-post-credential-timeout preserving credential.json byte-for-byte, then skipping next run
      const psResumeIso = join(work, 'ps-iso-resume');
      const psResumeCred = join(psResumeIso, 'ProgramData', 'imcodes-node', 'credential.json');
      const psResumeSvc = join(psResumeIso, 'var', 'service-registered.flag');
      const psResumePending = join(psResumeIso, 'protected-hklm', 'edge-install.pending');
      const psResumeLog = join(work, 'ps-resume.log');
      const psResumeStub = join(work, 'ps-resume-stub.sh');
      writeFileSync(
        psResumeStub,
        `#!/bin/sh
echo call >> "${psResumeLog}"
CRED="${psResumeCred}"
SVC="${psResumeSvc}"
if [ ! -f "$CRED" ]; then
  mkdir -p "$(dirname "$CRED")"
  printf '{"nodeId":"win-anon-node","token":"exact-win-secret"}\\n' > "$CRED"
  i=0
  while [ "$i" -lt 150 ]; do
    echo "win-rd-hang-$i"
    i=$((i + 1))
    sleep 0.15
  done
  exit 0
fi
mkdir -p "$(dirname "$SVC")"
printf 'registered\\n' > "$SVC"
exit 0
`,
        { mode: 0o755 },
      );
      const wr1 = runInstallEdgePs1(psResumeStub, psResumeIso, 800);
      expect(wr1.status).toBe(124);
      expect(existsSync(psResumeCred)).toBe(true);
      expect(existsSync(psResumeSvc)).toBe(false);
      expect(existsSync(psResumePending)).toBe(true);
      const winCredBefore = readFileSync(psResumeCred);

      const wr2 = runInstallEdgePs1(psResumeStub, psResumeIso, 2000);
      expect(wr2.status).toBe(0);
      expect(existsSync(psResumeSvc)).toBe(true);
      expect(readFileSync(psResumeCred)).toEqual(winCredBefore);
      expect(existsSync(psResumePending)).toBe(false);

      const wr3 = runInstallEdgePs1(psResumeStub, psResumeIso, 2000);
      expect(wr3.status).toBe(0);
      expect(readFileSync(psResumeLog, 'utf8').trim().split('\n')).toHaveLength(2);
    }

    // Fail closed when requireSign=true lacks an Installer identity on .pkg build
    const appPath = join(work, 'IM.codes.app');
    const edgeApp = join(work, 'IM.codes Node.app');
    mkdirSync(join(appPath, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(appPath, 'Contents', 'Info.plist'), '<plist/>', 'utf8');
    mkdirSync(join(edgeApp, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(edgeApp, 'Contents', 'MacOS', 'imcodes-node-macos'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    expect(() =>
      buildMacosPcAppPkg({
        appPath,
        version: '0.1.50',
        arch: 'universal',
        outDir: join(work, 'unsignable-out'),
        edgeNodeApp: edgeApp,
        requireSign: true,
        hostPlatform: 'darwin',
        env: { RUNNER_TEMP: join(work, 'no-keychain') },
        execFn: (cmd: string, args: string[]) => {
          if (cmd === '/usr/bin/pkgbuild' && args[0] === '--analyze') {
            writeFileSync(args[3]!, '<plist><array/></plist>');
          } else if (cmd === '/usr/bin/pkgbuild' || cmd === '/usr/bin/productbuild') {
            writeFileSync(args[args.length - 1]!, 'pkg');
          }
          return '';
        },
      }),
    ).toThrow(/Developer ID Installer identity/);

    // Verify darwin fetchVerifiedEdgeArtifactsForPcApp downloads & extracts IM.codes Node.app + bare edge binary
    const darZipBytes = Buffer.from('mock-zip-bytes');
    const darZipSha = createHash('sha256').update(darZipBytes).digest('hex');
    const darBareBytes = Buffer.from('#!/bin/sh\necho bare\n');
    const darBareSha = createHash('sha256').update(darBareBytes).digest('hex');
    const darFetchOut = join(work, 'fetched-dar');
    const darFetched = await fetchVerifiedEdgeArtifactsForPcApp({
      channel: 'master',
      platform: 'darwin',
      outDir: darFetchOut,
      hostPlatform: 'linux',
      retryDelayMs: 0,
      fetchFn: (async (url: string) => {
        if (url.endsWith('release-artifacts-manifest.json')) {
          return {
            ok: true,
            arrayBuffer: async () =>
              Buffer.from(
                JSON.stringify({
                  schemaVersion: 1,
                  version: '0.1.99',
                  artifacts: {
                    'node-macos-app:mac:universal:edge': {
                      asset: 'node-macos-app',
                      assetFilename: 'imcodes-edge-macos-app.zip',
                      sha256: darZipSha,
                      sizeBytes: darZipBytes.byteLength,
                    },
                    'node:mac:universal:edge': {
                      asset: 'node',
                      assetFilename: 'imcodes-edge-macos',
                      sha256: darBareSha,
                      sizeBytes: darBareBytes.byteLength,
                    },
                  },
                }),
              ),
          };
        }
        if (url.endsWith('imcodes-edge-macos-app.zip')) {
          return { ok: true, arrayBuffer: async () => darZipBytes };
        }
        return { ok: true, arrayBuffer: async () => darBareBytes };
      }) as unknown as typeof fetch,
      execFn: (cmd: string, args: string[]) => {
        if (cmd === 'unzip') {
          const destIdx = args.indexOf('-d');
          const destRoot = destIdx >= 0 ? args[destIdx + 1]! : darFetchOut;
          const exeTarget = join(destRoot, 'IM.codes Node.app', 'Contents', 'MacOS', 'imcodes-node-macos');
          mkdirSync(join(exeTarget, '..'), { recursive: true });
          writeFileSync(exeTarget, '#!/bin/sh\necho app\n', { mode: 0o755 });
        }
        return '';
      },
    });
    expect(darFetched.edgeNodeApp).toBe(join(darFetchOut, 'IM.codes Node.app'));
    expect(darFetched.edgeNodeExe).toBeUndefined();

    // Class 3 counterexamples: release/default fetch fails when signed IM.codes Node.app bundle is absent (bare binary alone fails),
    // fails closed if codesign verification fails, and buildMacosPcAppPkg rejects bare edgeNodeExe unless local allowBareEdgeFallback is opted in.
    await expect(
      fetchVerifiedEdgeArtifactsForPcApp({
        channel: 'master',
        platform: 'darwin',
        outDir: join(work, 'missing-app-bundle'),
        retryDelayMs: 0,
        fetchFn: (async () => ({
          ok: true,
          arrayBuffer: async () =>
            Buffer.from(
              JSON.stringify({
                schemaVersion: 1,
                artifacts: {
                  'node:mac:universal:edge': {
                    asset: 'node',
                    assetFilename: 'imcodes-edge-macos',
                    sha256: darBareSha,
                    sizeBytes: darBareBytes.byteLength,
                  },
                },
              }),
            ),
        })) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/Missing required signed macOS bundle node-macos-app:mac:universal:edge/);

    await expect(
      fetchVerifiedEdgeArtifactsForPcApp({
        channel: 'master',
        platform: 'darwin',
        outDir: join(work, 'bad-codesign'),
        hostPlatform: 'linux',
        verifyBundleSignature: true,
        retryDelayMs: 0,
        fetchFn: (async (url: string) => {
          if (url.endsWith('release-artifacts-manifest.json')) {
            return {
              ok: true,
              arrayBuffer: async () =>
                Buffer.from(
                  JSON.stringify({
                    schemaVersion: 1,
                    artifacts: {
                      'node-macos-app:mac:universal:edge': {
                        asset: 'node-macos-app',
                        assetFilename: 'imcodes-edge-macos-app.zip',
                        sha256: darZipSha,
                        sizeBytes: darZipBytes.byteLength,
                      },
                    },
                  }),
                ),
            };
          }
          return { ok: true, arrayBuffer: async () => darZipBytes };
        }) as unknown as typeof fetch,
        execFn: (cmd: string, args: string[]) => {
          if (cmd === 'unzip') {
            const destIdx = args.indexOf('-d');
            const destRoot = destIdx >= 0 ? args[destIdx + 1]! : join(work, 'bad-codesign');
            const exeTarget = join(destRoot, 'IM.codes Node.app', 'Contents', 'MacOS', 'imcodes-node-macos');
            mkdirSync(join(exeTarget, '..'), { recursive: true });
            writeFileSync(exeTarget, '#!/bin/sh\necho app\n', { mode: 0o755 });
            return '';
          }
          if (cmd === 'codesign') {
            throw new Error('codesign verification failed');
          }
          return '';
        },
      }),
    ).rejects.toThrow(/codesign verification failed/);

    const bareMacExe = join(work, 'bare-imcodes-edge-macos');
    writeFileSync(bareMacExe, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    expect(() =>
      buildMacosPcAppPkg({
        appPath,
        version: '0.1.50',
        arch: 'universal',
        outDir: join(work, 'bare-rejected-out'),
        edgeNodeExe: bareMacExe,
        emitStageOnly: true,
      }),
    ).toThrow(/requires signed IM\.codes Node\.app/);
    const bareOptInStaged = buildMacosPcAppPkg({
      appPath,
      version: '0.1.50',
      arch: 'universal',
      outDir: join(work, 'bare-optin-out'),
      edgeNodeExe: bareMacExe,
      allowBareEdgeFallback: true,
      emitStageOnly: true,
    });
    expect(bareOptInStaged.hasEdgeNode).toBe(true);
    expect(() =>
      parseBuildPcAppArgs(['--platform', 'darwin', '--require-sign', '--allow-bare-edge-node']),
    ).toThrow(/--allow-bare-edge-node cannot be combined/);

    // Verify runBuildPcApp forwards edge args & invokes buildMacosPkgFn on darwin
    const pkgCalls: Array<Record<string, unknown>> = [];
    const darOut = join(work, 'dar-out');
    const darApp = join(darOut, 'mac-universal', 'IM.codes.app');
    const darBin = join(work, 'imcodes-darwin');
    const darTmux = createTmuxFixture(join(work, 'tmux-darwin'));
    const darSpeech = join(work, 'imcodes-speech');
    writeFileSync(darBin, '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(darSpeech, '#!/bin/sh\n', { mode: 0o755 });
    const darReport = await runBuildPcApp(
      {
        platform: 'darwin',
        arch: 'universal',
        version: '0.1.50',
        nodeExe: darBin,
        edgeNodeApp: edgeApp,
        requireEdgeNode: true,
        tmuxDir: darTmux,
        outDir: darOut,
        stageDir: join(work, 'dar-stage'),
        appPath: darApp,
        skipBuild: true,
      },
      {
        platform: 'darwin',
        ensureBuiltNodeExeFn: () => darBin,
        ensureBuiltDaemonRuntimeFn: () => null,
        ensureBuiltBundledTmuxFn: async () => darTmux,
        buildMacosSpeechHelperFn: () => darSpeech,
        buildMacosVisionOcrHelperFn: () => undefined,
        buildMacosSpeechMlxHelperFn: () => null,
        electronBuilderBuildFn: async () => [join(darOut, 'IM.codes-0.1.50-universal.zip')],
        verifyPackagedMacosAppFn: () => ({ ok: true }),
        buildMacosPkgFn: (args: Record<string, unknown>) => {
          pkgCalls.push(args);
          return { pkgPath: join(darOut, 'IM.codes-0.1.50-universal.pkg'), signed: false, notarized: false, hasEdgeNode: true };
        },
      },
    );
    expect(pkgCalls).toHaveLength(1);
    expect(pkgCalls[0]!.edgeNodeApp).toBe(edgeApp);
    expect(pkgCalls[0]!.requireEdgeNode).toBe(true);
    expect(darReport.artifactPaths).toContain(join(darOut, 'IM.codes-0.1.50-universal.pkg'));

    // Fetch & SHA-256 verify from manifest (retries transient error, rejects tampered bytes)
    const edgeBytes = Buffer.from('signed-edge-exe-bytes');
    const edgeSha = createHash('sha256').update(edgeBytes).digest('hex');
    let attempts = 0;
    const fetched = await fetchVerifiedEdgeArtifactsForPcApp({
      channel: 'dev',
      platform: 'win32',
      outDir: join(work, 'fetched'),
      retryDelayMs: 0,
      fetchFn: (async (url: string) => {
        attempts += 1;
        if (attempts === 1) return { ok: false, status: 503 };
        if (url.endsWith('release-artifacts-manifest.json')) {
          return {
            ok: true,
            arrayBuffer: async () =>
              Buffer.from(
                JSON.stringify({
                  schemaVersion: 1,
                  version: '0.1.99-dev.1',
                  artifacts: {
                    'node:win:x64:edge': {
                      asset: 'node',
                      assetFilename: 'imcodes-edge.exe',
                      sha256: edgeSha,
                      sizeBytes: edgeBytes.byteLength,
                    },
                  },
                }),
              ),
          };
        }
        return { ok: true, arrayBuffer: async () => edgeBytes };
      }) as unknown as typeof fetch,
    });
    expect(fetched.edgeNodeExe).toBe(join(work, 'fetched', 'imcodes-edge.exe'));
    expect(readFileSync(fetched.edgeNodeExe!)).toEqual(edgeBytes);

    await expect(
      fetchVerifiedEdgeArtifactsForPcApp({
        channel: 'master',
        platform: 'win32',
        outDir: join(work, 'tampered'),
        retryDelayMs: 0,
        fetchFn: (async (url: string) => {
          if (url.endsWith('release-artifacts-manifest.json')) {
            return {
              ok: true,
              arrayBuffer: async () =>
                Buffer.from(
                  JSON.stringify({
                    schemaVersion: 1,
                    artifacts: {
                      'node:win:x64:edge': {
                        asset: 'node',
                        assetFilename: 'imcodes-edge.exe',
                        sha256: '0'.repeat(64),
                        sizeBytes: edgeBytes.byteLength,
                      },
                    },
                  }),
                ),
            };
          }
          return { ok: true, arrayBuffer: async () => edgeBytes };
        }) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/SHA-256 mismatch/);

    expect(renderLocaleServersIni([])).toBe('[servers]\ndefault=https://app.im.codes\n');
    const parsedArgs = parseBuildPcAppArgs([
      '--platform',
      'darwin',
      '--arch',
      'universal',
      '--edge-node-exe',
      '/tmp/edge',
      '--edge-node-app',
      '/tmp/IM.codes Node.app',
      '--require-edge-node',
    ]);
    expect(parsedArgs.requireEdgeNode).toBe(true);
    expect(parsedArgs.edgeNodeExe).toBe('/tmp/edge');
    expect(parsedArgs.edgeNodeApp).toBe('/tmp/IM.codes Node.app');

    // Class 4 counterexamples: R2 prefix + dev/master channel URL parity across Windows & macOS
    for (const ch of ['dev', 'master'] as const) {
      for (const prefixCase of [
        { rawPrefix: '', expectedMid: '' },
        { rawPrefix: 'custom/tier/', expectedMid: 'custom/tier/' },
      ]) {
        const seenUrls: string[] = [];
        const prefixedOut = await fetchVerifiedEdgeArtifactsForPcApp({
          channel: ch,
          platform: 'win32',
          r2Prefix: prefixCase.rawPrefix,
          outDir: join(work, `prefixed-${ch}-${prefixCase.expectedMid ? 'yes' : 'no'}`),
          retryDelayMs: 0,
          fetchFn: (async (url: string) => {
            seenUrls.push(url);
            if (url.endsWith('release-artifacts-manifest.json')) {
              return {
                ok: true,
                arrayBuffer: async () =>
                  Buffer.from(
                    JSON.stringify({
                      schemaVersion: 1,
                      artifacts: {
                        'node:win:x64:edge': {
                          asset: 'node',
                          assetFilename: 'imcodes-edge.exe',
                          sha256: edgeSha,
                          sizeBytes: edgeBytes.byteLength,
                        },
                      },
                    }),
                  ),
              };
            }
            return { ok: true, arrayBuffer: async () => edgeBytes };
          }) as unknown as typeof fetch,
        });
        expect(seenUrls).toEqual([
          `https://dl.im.codes/${prefixCase.expectedMid}${ch}/release-artifacts-manifest.json`,
          `https://dl.im.codes/${prefixCase.expectedMid}${ch}/imcodes-edge.exe`,
        ]);
        expect(prefixedOut.manifestUrl).toBe(
          `https://dl.im.codes/${prefixCase.expectedMid}${ch}/release-artifacts-manifest.json`,
        );
      }
    }
    const parsedPrefixedArgs = parseBuildPcAppArgs([
      '--fetch-edge',
      '--channel',
      'dev',
      '--r2-prefix',
      'tenant/ns',
      '--platform',
      'darwin',
    ]);
    expect(parsedPrefixedArgs.r2Prefix).toBe('tenant/ns');

    const wfYml = readFileSync('.github/workflows/build-pc-app.yml', 'utf8');
    expect(wfYml).toContain('--fetch-edge');
    expect(wfYml).toContain('--r2-prefix');
    expect(wfYml).toContain('CONTROLLED_NODE_ARTIFACT_R2_PREFIX');
    expect(wfYml).toContain('--edge-node-app "dist-node-exe/pc-app-edge/IM.codes Node.app"');
    expect(wfYml).toContain('--require-edge-node');
    expect(wfYml).toContain('apps/pc-app/release/*.pkg');
    expect(wfYml).toContain('IMCODES_MACOS_INSTALLER_P12_BASE64');
  });

  it('imports scripts/build-pc-app.mjs directly under native node without Vite/tsx module hooks', () => {
    const stdout = execFileSync(
      process.execPath,
      ['-e', "import('./scripts/build-pc-app.mjs').then((m) => { if (typeof m.runBuildPcApp !== 'function') throw new Error('missing runBuildPcApp'); console.log('BUILD_PC_APP_NATIVE_IMPORT_OK'); })"],
      { encoding: 'utf8' },
    );
    expect(stdout).toContain('BUILD_PC_APP_NATIVE_IMPORT_OK');
  });

  it('stages, merges (macOS universal), configures electron-builder, and smoke-verifies bundled daemon-runtime across win32, darwin, and linux', async () => {
    const work = makeTempDir('imcodes-pc-daemon-runtime-');

    const createDaemonRuntimeFixture = (dir: string, osKind: 'win32' | 'darwin' | 'linux', extraTag = '') => {
      mkdirSync(join(dir, 'bin'), { recursive: true });
      mkdirSync(join(dir, 'package', 'dist', 'src'), { recursive: true });
      writeFileSync(join(dir, 'package', 'package.json'), '{"name":"imcodes","version":"0.1.0"}\n');
      writeFileSync(join(dir, 'package', 'dist', 'src', 'index.js'), '// entry\n');
      if (osKind === 'win32') {
        writeFileSync(join(dir, 'node.exe'), 'MZ-node');
        writeFileSync(join(dir, 'bin', 'imcodes.cmd'), '@ECHO off\r\necho 0.1.0\r\n');
      } else {
        writeFileSync(join(dir, 'bin', 'node'), `#!/bin/sh\necho node-${extraTag}\n`, { mode: 0o755 });
        writeFileSync(
          join(dir, 'bin', 'imcodes'),
          '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "0.1.0"; elif [ "$1" = "bind" ] && [ "$2" = "--help" ]; then echo "Usage: imcodes bind <url>"; else exit 2; fi\n',
          { mode: 0o755 },
        );
      }
      return dir;
    };

    const parsedWin = parseBuildPcAppArgs([
      '--platform', 'win32',
      '--daemon-runtime-dir', join(work, 'dr-win'),
      '--require-daemon-runtime',
    ]);
    expect(parsedWin.requireDaemonRuntime).toBe(true);
    expect(parsedWin.daemonRuntimeDir).toBe(resolve(join(work, 'dr-win')));

    const parsedMac = parseBuildPcAppArgs([
      '--platform', 'darwin',
      '--arch', 'universal',
      '--daemon-runtime-dir', join(work, 'dr-arm64'),
      '--daemon-runtime-x64-dir', join(work, 'dr-x64'),
      '--require-daemon-runtime',
    ]);
    expect(parsedMac.daemonRuntimeX64Dir).toBe(resolve(join(work, 'dr-x64')));

    const parsedLinux = parseBuildPcAppArgs(['--platform', 'linux', '--require-daemon-runtime']);
    expect(parsedLinux.platform).toBe('linux');
    expect(parsedLinux.requireDaemonRuntime).toBe(true);

    const winDaemon = join(work, 'imcodes-node.exe');
    writeFileSync(winDaemon, 'MZ-node-exe');
    expect(() =>
      stagePcAppResources({
        platform: 'win32',
        nodeExePath: winDaemon,
        requireDaemonRuntime: true,
        stageDir: join(work, 'stage-win-missing'),
      }),
    ).toThrow(/--require-daemon-runtime/);

    const drWin = createDaemonRuntimeFixture(join(work, 'dr-win'), 'win32');
    const stagedWin = stagePcAppResources({
      platform: 'win32',
      nodeExePath: winDaemon,
      daemonRuntimeDir: drWin,
      requireDaemonRuntime: true,
      stageDir: join(work, 'stage-win'),
    });
    expect(existsSync(join(stagedWin.stageDir, 'daemon-runtime', 'bin', 'imcodes.cmd'))).toBe(true);
    expect(existsSync(join(stagedWin.stageDir, 'daemon-runtime', 'node.exe'))).toBe(true);

    const drLinux = createDaemonRuntimeFixture(join(work, 'dr-linux'), 'linux');
    const linuxNodeExe = join(work, 'imcodes-linux');
    writeFileSync(
      linuxNodeExe,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "0.1.0"; elif [ "$1" = "bind" ] && [ "$2" = "--help" ]; then echo "Usage: imcodes bind <url>"; else exit 2; fi\n',
      { mode: 0o755 },
    );
    const stagedLinux = stagePcAppResources({
      platform: 'linux',
      nodeExePath: linuxNodeExe,
      daemonRuntimeDir: drLinux,
      requireDaemonRuntime: true,
      stageDir: join(work, 'stage-linux'),
    });
    expect(existsSync(join(stagedLinux.stageDir, 'daemon-runtime', 'bin', 'imcodes'))).toBe(true);

    const macStageWithRuntime = join(work, 'stage-mac-cfg');
    createDaemonRuntimeFixture(join(macStageWithRuntime, 'daemon-runtime'), 'darwin');
    const macCfg = createPcAppElectronBuilderConfig({
      platform: 'darwin',
      macArch: 'universal',
      macStageDir: macStageWithRuntime,
      env: {},
    });
    expect(macCfg.mac.binaries).toContain(PC_APP_MAC_DAEMON_RUNTIME_NODE);
    expect(macCfg.mac.x64ArchFiles).toBe(PC_APP_MAC_MLX_BINARY);
    expect(macCfg.mac.extraResources[0]).toMatchObject({
      from: macStageWithRuntime,
      to: '.',
      filter: ['**/*', '!daemon-runtime', '!daemon-runtime/**'],
    });
    expect(macCfg.linux.extraResources).toBeDefined();

    const { default: afterPack } = await import('../../apps/pc-app/scripts/after-pack.mjs');
    const prevMacStageDir = process.env.IMCODES_PC_APP_MAC_STAGE_DIR;
    process.env.IMCODES_PC_APP_MAC_STAGE_DIR = macStageWithRuntime;
    try {
      const uniOutDir = join(work, 'after-pack-universal');
      mkdirSync(join(uniOutDir, 'IM.codes.app', 'Contents', 'Resources'), { recursive: true });
      await afterPack({
        electronPlatformName: 'darwin',
        arch: 4,
        appOutDir: uniOutDir,
        packager: { appInfo: { productFilename: 'IM.codes' } },
      });
      expect(existsSync(join(uniOutDir, 'IM.codes.app', 'Contents', 'Resources', 'daemon-runtime', 'bin', 'imcodes'))).toBe(true);

      const armOutDir = join(work, 'after-pack-arm64');
      mkdirSync(join(armOutDir, 'IM.codes.app', 'Contents', 'Resources'), { recursive: true });
      await afterPack({
        electronPlatformName: 'darwin',
        arch: 3,
        appOutDir: armOutDir,
        packager: { appInfo: { productFilename: 'IM.codes' } },
      });
      expect(existsSync(join(armOutDir, 'IM.codes.app', 'Contents', 'Resources', 'daemon-runtime'))).toBe(false);
    } finally {
      if (prevMacStageDir === undefined) delete process.env.IMCODES_PC_APP_MAC_STAGE_DIR;
      else process.env.IMCODES_PC_APP_MAC_STAGE_DIR = prevMacStageDir;
    }

    const armDir = createDaemonRuntimeFixture(join(work, 'uni-arm64'), 'darwin', 'arm64');
    const x64Dir = createDaemonRuntimeFixture(join(work, 'uni-x64'), 'darwin', 'x64');
    writeFileSync(join(armDir, 'daemon-runtime.files.json'), '{}');
    writeFileSync(join(x64Dir, 'daemon-runtime.files.json'), '{}');
    mkdirSync(join(armDir, 'package', 'node_modules', 'node-pty', 'build', 'Release'), { recursive: true });
    writeFileSync(join(armDir, 'package', 'node_modules', 'node-pty', 'build', 'Release', 'pty.node'), 'host-only');
    mkdirSync(join(armDir, 'package', 'node_modules', '@img', 'sharp-darwin-arm64'), { recursive: true });
    writeFileSync(join(armDir, 'package', 'node_modules', '@img', 'sharp-darwin-arm64', 'lib.node'), 'arm64-addon');
    mkdirSync(join(x64Dir, 'package', 'node_modules', '@img', 'sharp-darwin-x64'), { recursive: true });
    writeFileSync(join(x64Dir, 'package', 'node_modules', '@img', 'sharp-darwin-x64', 'lib.node'), 'x64-addon');
    writeFileSync(join(armDir, 'bin', 'node'), Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x01]), { mode: 0o755 });
    writeFileSync(join(x64Dir, 'bin', 'node'), Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x02]), { mode: 0o755 });
    const uniCalls: Array<{ cmd: string; args: string[] }> = [];
    const uniFatPaths = new Set<string>();
    const mergedUniDir = mergeUniversalMacosDaemonRuntime({
      arm64Dir: armDir,
      x64Dir,
      outDir: join(work, 'uni-merged'),
      execFn: (cmd: string, args: string[]) => {
        uniCalls.push({ cmd, args });
        if (cmd === 'lipo' && args[0] === '-archs') {
          if (uniFatPaths.has(args[1]!)) return 'arm64 x86_64\n';
          return args[1] === join(work, 'uni-merged', 'bin', 'node') ? 'arm64\n' : 'x86_64\n';
        }
        if (cmd === 'lipo' && args[0] === '-create') {
          const outIdx = args.indexOf('-output');
          const tmpOut = args[outIdx + 1]!;
          writeFileSync(tmpOut, Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00]), { mode: 0o755 });
          uniFatPaths.add(tmpOut.replace(/\.universal\.tmp$/u, ''));
        }
        return Buffer.alloc(0);
      },
      env: {},
    });
    expect(existsSync(join(mergedUniDir, 'package', 'node_modules', '@img', 'sharp-darwin-arm64', 'lib.node'))).toBe(true);
    expect(existsSync(join(mergedUniDir, 'package', 'node_modules', '@img', 'sharp-darwin-x64', 'lib.node'))).toBe(true);
    expect(existsSync(join(mergedUniDir, 'package', 'node_modules', 'node-pty', 'build'))).toBe(false);
    expect(existsSync(join(mergedUniDir, 'daemon-runtime.files.json'))).toBe(false);
    expect(uniCalls.some((c) => c.cmd === 'lipo' && c.args.includes('-create'))).toBe(true);
    expect(uniCalls.some((c) => c.cmd === 'codesign')).toBe(true);

    const linuxAppDir = join(work, 'linux-unpacked');
    mkdirSync(join(linuxAppDir, 'resources'), { recursive: true });
    cpSync(join(stagedLinux.stageDir, 'imcodes'), join(linuxAppDir, 'resources', 'imcodes'));
    chmodSync(join(linuxAppDir, 'resources', 'imcodes'), 0o755);
    cpSync(join(stagedLinux.stageDir, 'daemon-runtime'), join(linuxAppDir, 'resources', 'daemon-runtime'), { recursive: true });
    const linuxVerified = verifyPackagedLinuxDir(linuxAppDir, { requireDaemonRuntime: true });
    expect(linuxVerified.daemonVersion).toBe('0.1.0');
    expect(linuxVerified.daemonRuntime?.cliVersion).toBe('0.1.0');
    expect(linuxVerified.daemonRuntime?.bindHelpVerified).toBe(true);

    const badResDir = join(work, 'bad-resources');
    createDaemonRuntimeFixture(join(badResDir, 'daemon-runtime'), 'win32');
    expect(() =>
      verifyPackagedDaemonRuntime({
        resourcesDir: badResDir,
        platform: 'win32',
        requireDaemonRuntime: true,
        execFn: (_cmd: string, args: string[]) => (args[0] === '--version' ? '0.1.0' : 'entering pending_setup'),
      }),
    ).toThrow(/unexpectedly entered controlled-node flow/);

    const badTopLinuxDir = join(work, 'bad-top-linux-unpacked');
    mkdirSync(join(badTopLinuxDir, 'resources'), { recursive: true });
    writeFileSync(join(badTopLinuxDir, 'resources', 'imcodes'), '#!/bin/sh\necho "entering pending_setup"\n', { mode: 0o755 });
    cpSync(join(stagedLinux.stageDir, 'daemon-runtime'), join(badTopLinuxDir, 'resources', 'daemon-runtime'), { recursive: true });
    expect(() => verifyPackagedLinuxDir(badTopLinuxDir, { requireDaemonRuntime: true })).toThrow(
      /unexpectedly entered controlled-node flow/,
    );

    const wfRaw = readFileSync('.github/workflows/build-pc-app.yml', 'utf8');
    expect(wfRaw).not.toContain('scripts/build-daemon-runtime.mjs');
    expect(wfRaw).toContain('--fetch-daemon-runtime');
    expect(wfRaw).toContain('--daemon-runtime-dir dist-node-exe/pc-app-daemon-runtime/darwin-arm64');
    expect(wfRaw).toContain('--daemon-runtime-x64-dir dist-node-exe/pc-app-daemon-runtime/darwin-x64');
    expect(wfRaw).toContain('--daemon-runtime-dir dist-node-exe/pc-app-daemon-runtime/win32-x64');
    expect(wfRaw).toContain('--require-daemon-runtime');
    expect(wfRaw).toContain('--require-sign');

    const wfDoc = parseYaml(wfRaw) as {
      jobs: Record<string, { steps: Array<{ name?: string; uses?: string; if?: string; with?: Record<string, unknown>; run?: string }> }>;
    };
    const macSetupNode = wfDoc.jobs['build-macos']!.steps.find((s) => s.uses?.startsWith('actions/setup-node@'));
    expect(macSetupNode?.with?.cache).toBe("${{ runner.environment != 'self-hosted' && 'npm' || '' }}");
    expect(String(macSetupNode?.with?.['cache-dependency-path'])).toContain('apps/pc-app/package-lock.json');
    const macElectronCache = wfDoc.jobs['build-macos']!.steps.find(
      (s) => s.uses?.startsWith('actions/cache@') && String(s.with?.path).includes('~/Library/Caches/electron-builder'),
    );
    expect(macElectronCache).toBeTruthy();
    expect(macElectronCache?.if).toBe("runner.environment != 'self-hosted'");
    expect(
      wfDoc.jobs['build-macos']!.steps.some(
        (s) =>
          s.uses?.startsWith('actions/cache@')
          && String(s.with?.path).includes('~/Library/Caches/org.swift.swiftpm')
          && String(s.with?.path).includes('apps/pc-app/native/qwen3-asr/.build'),
      ),
    ).toBe(true);

    const winSetupNode = wfDoc.jobs['build-windows']!.steps.find((s) => s.uses?.startsWith('actions/setup-node@'));
    expect(winSetupNode?.with?.cache).toBe('npm');
    expect(String(winSetupNode?.with?.['cache-dependency-path'])).toContain('apps/pc-app/package-lock.json');
    expect(
      wfDoc.jobs['build-windows']!.steps.some(
        (s) => s.uses?.startsWith('actions/cache@') && String(s.with?.path).includes('~/AppData/Local/electron-builder/Cache'),
      ),
    ).toBe(true);
  });

  it('fetches, stream-verifies, extracts, and validates CalVer daemon-runtime from R2 across darwin, win32, and linux', async () => {
    const work = makeTempDir('imcodes-fetch-daemon-runtime-');

    const createArchiveFixture = (name: string, osKind: 'darwin' | 'win32' | 'linux', format: 'tar.gz' | 'zip', ver: string) => {
      const stage = join(work, `stage-${name}`);
      mkdirSync(join(stage, 'bin'), { recursive: true });
      mkdirSync(join(stage, 'package', 'dist', 'src'), { recursive: true });
      writeFileSync(join(stage, 'package', 'package.json'), JSON.stringify({ name: 'imcodes', version: ver }));
      writeFileSync(join(stage, 'package', 'dist', 'src', 'index.js'), '// entry\n');
      if (osKind === 'win32') {
        writeFileSync(join(stage, 'node.exe'), 'MZ-win-node');
        writeFileSync(join(stage, 'bin', 'imcodes.cmd'), `@ECHO off\r\necho ${ver}\r\n`);
      } else {
        writeFileSync(join(stage, 'bin', 'node'), `#!/bin/sh\necho ${ver}\n`, { mode: 0o755 });
        writeFileSync(join(stage, 'bin', 'imcodes'), `#!/bin/sh\necho ${ver}\n`, { mode: 0o755 });
      }
      const archivePath = join(work, `${name}.${format}`);
      createArchiveFromDir(stage, archivePath, format, { platform: 'linux' });
      const bytes = readFileSync(archivePath);
      return {
        bytes,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        sizeBytes: bytes.byteLength,
      };
    };

    const makeStreamingResponse = (bytes: Buffer) => ({
      ok: true,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          const mid = Math.floor(bytes.byteLength / 2);
          controller.enqueue(bytes.subarray(0, mid));
          controller.enqueue(bytes.subarray(mid));
          controller.close();
        },
      }),
      arrayBuffer: async () => {
        throw new Error('must stream archive to disk without arrayBuffer() buffering');
      },
    });

    const armVer = '2026.12.10260-dev.8255';
    const x64Ver = '2026.12.10260-dev.8255';
    const winVer = '2026.12.10260';
    const linVer = '2026.12.10260-dev.8255';
    const armPkg = createArchiveFixture('darwin-arm64', 'darwin', 'tar.gz', armVer);
    const x64Pkg = createArchiveFixture('darwin-x64', 'darwin', 'tar.gz', x64Ver);
    const winPkg = createArchiveFixture('win32-x64', 'win32', 'zip', winVer);
    const linPkg = createArchiveFixture('linux-x64', 'linux', 'tar.gz', linVer);

    const manifestDoc = {
      schemaVersion: 1,
      version: armVer,
      artifacts: {
        'daemon-runtime:mac:arm64': {
          asset: 'daemon-runtime',
          assetFilename: 'daemon-runtime-darwin-arm64.tar.gz',
          relativePath: 'daemon-runtime/daemon-runtime-darwin-arm64.tar.gz',
          sha256: armPkg.sha256,
          sizeBytes: armPkg.sizeBytes,
          version: armVer,
        },
        'daemon-runtime:mac:x64': {
          asset: 'daemon-runtime',
          assetFilename: 'daemon-runtime-darwin-x64.tar.gz',
          relativePath: 'daemon-runtime/daemon-runtime-darwin-x64.tar.gz',
          sha256: x64Pkg.sha256,
          sizeBytes: x64Pkg.sizeBytes,
          version: x64Ver,
        },
        'daemon-runtime:win:x64': {
          asset: 'daemon-runtime',
          assetFilename: 'daemon-runtime-win32-x64.zip',
          relativePath: 'daemon-runtime/daemon-runtime-win32-x64.zip',
          sha256: winPkg.sha256,
          sizeBytes: winPkg.sizeBytes,
          version: winVer,
        },
        'daemon-runtime:linux:x64': {
          asset: 'daemon-runtime',
          assetFilename: 'daemon-runtime-linux-x64.tar.gz',
          relativePath: 'daemon-runtime/daemon-runtime-linux-x64.tar.gz',
          sha256: linPkg.sha256,
          sizeBytes: linPkg.sizeBytes,
          version: linVer,
        },
      },
    };

    let transientFailedOnce = false;
    const seenUrls: string[] = [];
    const fetchMock = (async (url: string) => {
      seenUrls.push(url);
      if (url.endsWith('release-artifacts-manifest.json')) {
        return { ok: true, arrayBuffer: async () => Buffer.from(JSON.stringify(manifestDoc)) };
      }
      if (/\/(dev|master)\/daemon-runtime-darwin-arm64.tar.gz$/.test(url)) {
        if (!transientFailedOnce) {
          transientFailedOnce = true;
          return { ok: false, status: 503 };
        }
        return makeStreamingResponse(armPkg.bytes);
      }
      if (/\/(dev|master)\/daemon-runtime-darwin-x64.tar.gz$/.test(url)) {
        return makeStreamingResponse(x64Pkg.bytes);
      }
      if (/\/(dev|master)\/daemon-runtime-win32-x64.zip$/.test(url)) {
        return makeStreamingResponse(winPkg.bytes);
      }
      if (/\/(dev|master)\/daemon-runtime-linux-x64.tar.gz$/.test(url)) {
        return makeStreamingResponse(linPkg.bytes);
      }
      return { ok: false, status: 404 };
    }) as unknown as typeof fetch;

    const darwinOut = join(work, 'out-darwin');
    const darwinRes = await fetchVerifiedDaemonRuntimeFromR2({
      channel: 'dev',
      platform: 'darwin',
      outDir: darwinOut,
      r2Prefix: 'custom/prefix/',
      retryDelayMs: 0,
      hostPlatform: 'linux',
      fetchFn: fetchMock,
    });
    expect(darwinRes.version).toBe(armVer);
    expect(darwinRes.daemonRuntimeDir).toBe(join(darwinOut, 'darwin-arm64'));
    expect(darwinRes.daemonRuntimeX64Dir).toBe(join(darwinOut, 'darwin-x64'));
    expect(assertBundledDaemonRuntimeLayout(join(darwinOut, 'darwin-arm64'), 'darwin')).toBeTruthy();
    expect(assertBundledDaemonRuntimeLayout(join(darwinOut, 'darwin-x64'), 'darwin')).toBeTruthy();
    expect(existsSync(join(darwinOut, '.darwin-arm64.tar.gz.tmp'))).toBe(false);
    expect(existsSync(join(darwinOut, '.darwin-x64.tar.gz.tmp'))).toBe(false);
    expect(seenUrls).toContain('https://dl.im.codes/custom/prefix/dev/release-artifacts-manifest.json');
    expect(seenUrls).toContain('https://dl.im.codes/custom/prefix/dev/daemon-runtime-darwin-arm64.tar.gz');

    const winOut = join(work, 'out-win32');
    const winRes = await fetchVerifiedDaemonRuntimeFromR2({
      channel: 'master',
      platform: 'win32',
      outDir: winOut,
      retryDelayMs: 0,
      hostPlatform: 'linux',
      fetchFn: fetchMock,
    });
    expect(winRes.version).toBe(winVer);
    expect(winRes.daemonRuntimeDir).toBe(join(winOut, 'win32-x64'));
    expect(assertBundledDaemonRuntimeLayout(join(winOut, 'win32-x64'), 'win32')).toBeTruthy();
    expect(existsSync(join(winOut, '.win32-x64.zip.tmp'))).toBe(false);

    const linuxOut = join(work, 'out-linux');
    const linuxRes = await fetchVerifiedDaemonRuntimeFromR2({
      channel: 'dev',
      platform: 'linux',
      outDir: linuxOut,
      retryDelayMs: 0,
      hostPlatform: 'linux',
      fetchFn: fetchMock,
    });
    expect(linuxRes.version).toBe(linVer);
    expect(assertBundledDaemonRuntimeLayout(join(linuxOut, 'linux-x64'), 'linux')).toBeTruthy();

    // Path traversal & relativePath validation counterexamples + legacy fallback
    expect(() => validateSafeArtifactRelativePath('../evil.zip', 'ok.zip')).toThrow(/Unsafe/);
    expect(() => validateSafeArtifactRelativePath('/etc/passwd', 'ok.zip')).toThrow(/Unsafe/);
    expect(() => validateSafeArtifactRelativePath('daemon-runtime\\win.zip', 'ok.zip')).toThrow(/Unsafe/);
    expect(() => validateSafeArtifactRelativePath('daemon-runtime//win.zip', 'ok.zip')).toThrow(/Unsafe/);
    expect(() => validateSafeArtifactRelativePath('', 'ok.zip')).toThrow(/Unsafe/);
    expect(validateSafeArtifactRelativePath(undefined, 'daemon-runtime-win32-x64.zip')).toBe('daemon-runtime-win32-x64.zip');

    // Reject shell version (0.1.x), size mismatch, and SHA-256 mismatch with full tmp cleanup
    await expect(
      fetchVerifiedDaemonRuntimeFromR2({
        channel: 'dev',
        platform: 'linux',
        outDir: join(work, 'bad-shell-ver'),
        retryDelayMs: 0,
        fetchFn: (async () => ({
          ok: true,
          arrayBuffer: async () =>
            Buffer.from(JSON.stringify({
              schemaVersion: 1,
              artifacts: {
                'daemon-runtime:linux:x64': {
                  assetFilename: 'daemon-runtime-linux-x64.tar.gz',
                  relativePath: 'daemon-runtime/daemon-runtime-linux-x64.tar.gz',
                  sha256: linPkg.sha256,
                  sizeBytes: linPkg.sizeBytes,
                  version: '0.1.42',
                },
              },
            })),
        })) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/expected CalVer release/);

    const badShaOut = join(work, 'bad-sha');
    await expect(
      fetchVerifiedDaemonRuntimeFromR2({
        channel: 'master',
        platform: 'linux',
        outDir: badShaOut,
        retryDelayMs: 0,
        fetchFn: (async (url: string) => {
          if (url.endsWith('release-artifacts-manifest.json')) {
            return {
              ok: true,
              arrayBuffer: async () =>
                Buffer.from(JSON.stringify({
                  schemaVersion: 1,
                  artifacts: {
                    'daemon-runtime:linux:x64': {
                      assetFilename: 'daemon-runtime-linux-x64.tar.gz',
                      relativePath: 'daemon-runtime/daemon-runtime-linux-x64.tar.gz',
                      sha256: '0'.repeat(64),
                      sizeBytes: linPkg.sizeBytes,
                      version: linVer,
                    },
                  },
                })),
            };
          }
          return makeStreamingResponse(linPkg.bytes);
        }) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/SHA-256 mismatch/);
    expect(existsSync(join(badShaOut, '.linux-x64.tar.gz.tmp'))).toBe(false);
    expect(existsSync(join(badShaOut, 'linux-x64'))).toBe(false);

    // Independent sizeBytes mismatch counterexample (valid sha256, wrong sizeBytes) -> rejects & cleans up
    const badSizeOut = join(work, 'bad-size');
    await expect(
      fetchVerifiedDaemonRuntimeFromR2({
        channel: 'master',
        platform: 'linux',
        outDir: badSizeOut,
        retryDelayMs: 0,
        fetchFn: (async (url: string) => {
          if (url.endsWith('release-artifacts-manifest.json')) {
            return {
              ok: true,
              arrayBuffer: async () =>
                Buffer.from(JSON.stringify({
                  schemaVersion: 1,
                  artifacts: {
                    'daemon-runtime:linux:x64': {
                      assetFilename: 'daemon-runtime-linux-x64.tar.gz',
                      relativePath: 'daemon-runtime/daemon-runtime-linux-x64.tar.gz',
                      sha256: linPkg.sha256,
                      sizeBytes: linPkg.sizeBytes + 17,
                      version: linVer,
                    },
                  },
                })),
            };
          }
          return makeStreamingResponse(linPkg.bytes);
        }) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/Size mismatch/);
    expect(existsSync(join(badSizeOut, '.linux-x64.tar.gz.tmp'))).toBe(false);
    expect(existsSync(join(badSizeOut, 'linux-x64'))).toBe(false);

    // Non-streaming archive response (missing body stream, only arrayBuffer) -> rejects without buffering
    const noStreamOut = join(work, 'no-stream');
    await expect(
      fetchVerifiedDaemonRuntimeFromR2({
        channel: 'master',
        platform: 'linux',
        outDir: noStreamOut,
        retryDelayMs: 0,
        fetchFn: (async (url: string) => {
          if (url.endsWith('release-artifacts-manifest.json')) {
            return {
              ok: true,
              arrayBuffer: async () =>
                Buffer.from(JSON.stringify({
                  schemaVersion: 1,
                  artifacts: {
                    'daemon-runtime:linux:x64': {
                      assetFilename: 'daemon-runtime-linux-x64.tar.gz',
                      relativePath: 'daemon-runtime/daemon-runtime-linux-x64.tar.gz',
                      sha256: linPkg.sha256,
                      sizeBytes: linPkg.sizeBytes,
                      version: linVer,
                    },
                  },
                })),
            };
          }
          return { ok: true, arrayBuffer: async () => linPkg.bytes };
        }) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/Response body stream missing/);
    expect(existsSync(join(noStreamOut, '.linux-x64.tar.gz.tmp'))).toBe(false);
    expect(existsSync(join(noStreamOut, 'linux-x64'))).toBe(false);

    // CLI args validation
    const fetchDrArgs = parseBuildPcAppArgs([
      '--fetch-daemon-runtime',
      '--channel', 'dev',
      '--platform', 'darwin',
      '--out-dir', 'dist-node-exe/pc-app-daemon-runtime',
    ]);
    expect(fetchDrArgs.fetchDaemonRuntime).toBe(true);
    expect(() => parseBuildPcAppArgs(['--fetch-edge', '--fetch-daemon-runtime'])).toThrow(/cannot be combined/);
  });

  it('enforces complete Developer ID Mach-O signing on universal macOS merge, handles overlapping lipo archs safely, and verifies Windows PE signatures under --require-sign', () => {
    const work = makeTempDir('imcodes-daemon-runtime-signing-');
    const createMacStage = (dir: string, archTag: 'arm64' | 'x64') => {
      mkdirSync(join(dir, 'bin'), { recursive: true });
      mkdirSync(join(dir, 'package', 'dist', 'src'), { recursive: true });
      mkdirSync(join(dir, 'package', 'node_modules', 'node-pty', 'prebuilds', `darwin-${archTag}`), { recursive: true });
      mkdirSync(join(dir, 'package', 'node_modules', 'fsevents'), { recursive: true });
      mkdirSync(join(dir, 'package', 'node_modules', 'partial-fat'), { recursive: true });
      writeFileSync(join(dir, 'package', 'package.json'), '{"name":"imcodes","version":"2026.12.1"}\n');
      writeFileSync(join(dir, 'package', 'dist', 'src', 'index.js'), '// entry\n');
      writeFileSync(join(dir, 'bin', 'node'), Buffer.from([0xcf, 0xfa, 0xed, 0xfe, archTag === 'arm64' ? 1 : 2]), { mode: 0o755 });
      writeFileSync(join(dir, 'bin', 'imcodes'), '#!/bin/sh\necho 2026.12.1\n', { mode: 0o755 });
      // Single-arch native addons & spawn-helper that do NOT overlap by relative path across arm64/x64
      writeFileSync(
        join(dir, 'package', 'node_modules', 'node-pty', 'prebuilds', `darwin-${archTag}`, 'pty.node'),
        Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x10]),
        { mode: 0o755 },
      );
      writeFileSync(
        join(dir, 'package', 'node_modules', 'node-pty', 'prebuilds', `darwin-${archTag}`, 'spawn-helper'),
        Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x20]),
        { mode: 0o755 },
      );
      // Prebuilt fat Mach-O (like fsevents.node: already arm64 + x86_64, differing only in codesign bytes)
      writeFileSync(
        join(dir, 'package', 'node_modules', 'fsevents', 'fsevents.node'),
        Buffer.from([0xca, 0xfe, 0xba, 0xbe, archTag === 'arm64' ? 0x11 : 0x22]),
        { mode: 0o755 },
      );
      // Partially overlapping fat Mach-O (dst: arm64, src: arm64 + x86_64)
      writeFileSync(
        join(dir, 'package', 'node_modules', 'partial-fat', 'partial.node'),
        Buffer.from([0xca, 0xfe, 0xba, 0xbe, archTag === 'arm64' ? 0x33 : 0x44]),
        { mode: 0o755 },
      );
    };

    const armDir = join(work, 'arm64');
    const x64Dir = join(work, 'x64');
    createMacStage(armDir, 'arm64');
    createMacStage(x64Dir, 'x64');

    const fatMergedTargets = new Set<string>();
    const makeLipoExec = (calls: string[][]) => (cmd: string, args: string[]) => {
      if (cmd === 'lipo') {
        calls.push(args);
        if (args[0] === '-archs') {
          const target = args[1]!;
          if (fatMergedTargets.has(target)) return 'arm64 x86_64\n';
          if (target.endsWith('fsevents.node')) return 'arm64 x86_64\n';
          if (target.endsWith('partial.node')) {
            return target.startsWith(x64Dir) ? 'arm64 x86_64\n' : 'arm64\n';
          }
          if (target.endsWith(join('bin', 'node'))) {
            return target.startsWith(x64Dir) ? 'x86_64\n' : 'arm64\n';
          }
          return 'arm64\n';
        }
        if (args[0] === '-thin' || args[0] === '-create') {
          const outPath = args[args.indexOf('-output') + 1]!;
          writeFileSync(outPath, Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x99]), { mode: 0o755 });
          if (args[0] === '-create') {
            fatMergedTargets.add(outPath.replace(/\.universal\.tmp$/u, ''));
          }
        }
      }
      return Buffer.alloc(0);
    };

    // Fail closed when requireSign=true has no IMCODES_MACOS_SIGNING_IDENTITY
    expect(() =>
      mergeUniversalMacosDaemonRuntime({
        arm64Dir: armDir,
        x64Dir,
        outDir: join(work, 'merged-fail'),
        requireSign: true,
        execFn: makeLipoExec([]),
        env: {},
      }),
    ).toThrow(/IMCODES_MACOS_SIGNING_IDENTITY/);

    // Temp files from partial-fat / lipo failure must be cleaned up by finally
    const failMergeOut = join(work, 'merged-lipo-fail');
    expect(() =>
      mergeUniversalMacosDaemonRuntime({
        arm64Dir: armDir,
        x64Dir,
        outDir: failMergeOut,
        execFn: (cmd: string, args: string[]) => {
          if (cmd === 'lipo' && args[0] === '-archs') {
            return args[1]!.endsWith('partial.node')
              ? (args[1]!.startsWith(x64Dir) ? 'arm64 x86_64\n' : 'arm64\n')
              : args[1]!.endsWith('fsevents.node')
                ? 'arm64 x86_64\n'
                : args[1]!.startsWith(x64Dir) ? 'x86_64\n' : 'arm64\n';
          }
          if (cmd === 'lipo' && args[0] === '-thin') {
            writeFileSync(args[args.indexOf('-output') + 1]!, Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), { mode: 0o755 });
          }
          if (cmd === 'lipo' && args[0] === '-create' && args.some((a) => a.includes('partial.node'))) {
            throw new Error('simulated lipo create failure');
          }
          if (cmd === 'lipo' && args[0] === '-create') {
            writeFileSync(args[args.indexOf('-output') + 1]!, Buffer.from([0xca, 0xfe, 0xba, 0xbe]), { mode: 0o755 });
          }
          return Buffer.alloc(0);
        },
        env: {},
      }),
    ).toThrow(/simulated lipo create failure/);
    expect(existsSync(join(failMergeOut, 'package', 'node_modules', 'partial-fat', 'partial.node.x86_64.slice.tmp'))).toBe(false);
    expect(existsSync(join(failMergeOut, 'package', 'node_modules', 'partial-fat', 'partial.node.universal.tmp'))).toBe(false);

    // With 40-hex Developer ID identity:
    // - fsevents.node (arm64 + x86_64 in both) skips lipo -create
    // - bin/node (disjoint arm64 + x86_64) runs lipo -create directly
    // - partial.node (dst=arm64, src=arm64+x86_64) runs lipo -thin x86_64 then lipo -create
    // - all package Mach-Os & bin/node get signed with hardened runtime + timestamp (bin/node last with entitlements)
    const identity = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
    const lipoCalls: string[][] = [];
    const codesignCalls: string[][] = [];
    const mergedDir = mergeUniversalMacosDaemonRuntime({
      arm64Dir: armDir,
      x64Dir,
      outDir: join(work, 'merged-ok'),
      requireSign: true,
      execFn: (cmd: string, args: string[]) => {
        if (cmd === 'codesign') {
          codesignCalls.push(args);
          return Buffer.alloc(0);
        }
        return makeLipoExec(lipoCalls)(cmd, args);
      },
      env: { IMCODES_MACOS_SIGNING_IDENTITY: identity },
    });

    const fseventsLipoCreates = lipoCalls.filter(
      (args) => args[0] === '-create' && args.some((a) => a.includes('fsevents.node')),
    );
    expect(fseventsLipoCreates).toHaveLength(0);

    const nodeLipoCreate = lipoCalls.find(
      (args) => args[0] === '-create' && args.some((a) => a.endsWith(join('bin', 'node'))),
    );
    expect(nodeLipoCreate).toBeDefined();
    expect(lipoCalls.some((args) => args[0] === '-thin' && args.some((a) => a.endsWith(join('bin', 'node'))))).toBe(false);

    const partialThin = lipoCalls.find(
      (args) => args[0] === '-thin' && args[1] === 'x86_64' && args[2]!.endsWith('partial.node'),
    );
    const partialCreate = lipoCalls.find(
      (args) => args[0] === '-create' && args.some((a) => a.includes('partial.node.x86_64.slice.tmp')),
    );
    expect(partialThin).toBeDefined();
    expect(partialCreate).toBeDefined();
    expect(existsSync(join(mergedDir, 'package', 'node_modules', 'partial-fat', 'partial.node.x86_64.slice.tmp'))).toBe(false);
    expect(existsSync(join(mergedDir, 'package', 'node_modules', 'partial-fat', 'partial.node.universal.tmp'))).toBe(false);

    expect(codesignCalls).toHaveLength(7); // fsevents.node + partial.node + 4 node-pty Mach-Os + bin/node
    for (const args of codesignCalls) {
      expect(args).toContain('--timestamp');
      expect(args).toContain('--options');
      expect(args).toContain('runtime');
      expect(args).toContain(identity);
    }
    const lastCall = codesignCalls[codesignCalls.length - 1]!;
    expect(lastCall[lastCall.length - 1]).toBe(join(mergedDir, 'bin', 'node'));
    expect(lastCall).toContain('--entitlements');

    // verifyPackagedMacosApp also verifies every Mach-O inside daemon-runtime/package
    const appPath = join(work, 'IM.codes.app');
    const resDir = join(appPath, 'Contents', 'Resources');
    createTmuxFixture(resDir);
    writeFileSync(join(resDir, 'imcodes'), '#!/bin/sh\necho 2026.12.1\n', { mode: 0o755 });
    writeFileSync(join(resDir, 'imcodes-speech'), '#!/bin/sh\n', { mode: 0o755 });
    cpSync(mergedDir, join(resDir, 'daemon-runtime'), { recursive: true });
    writeFileSync(
      join(resDir, 'daemon-runtime', 'bin', 'imcodes'),
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2026.12.1"; elif [ "$1" = "bind" ] && [ "$2" = "--help" ]; then echo "Usage: imcodes bind <url>"; else exit 2; fi\n',
      { mode: 0o755 },
    );
    const macVerifyArgs: string[][] = [];
    verifyPackagedMacosApp(appPath, {
      requireDaemonRuntime: true,
      execFn: (cmd: string, args: string[]) => {
        if (cmd.endsWith('lipo')) return 'arm64 x86_64\n';
        if (cmd === '/usr/bin/otool') {
          return `${join(resDir, 'bin', 'tmux')}:\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1356.0.0)\n`;
        }
        if (cmd === 'codesign') {
          macVerifyArgs.push(args);
          return '';
        }
        if (args[0] === '--version') return '2026.12.1\n';
        if (args[0] === 'bind') return 'Usage: imcodes bind <url>\n';
        return '';
      },
    });
    const verifiedTargets = macVerifyArgs.map((a) => a[a.length - 1]);
    expect(verifiedTargets.some((p) => p.endsWith('pty.node'))).toBe(true);
    expect(verifiedTargets.some((p) => p.endsWith('spawn-helper'))).toBe(true);
    expect(verifiedTargets.some((p) => p.endsWith(join('daemon-runtime', 'bin', 'node')))).toBe(true);

    // Windows daemon-runtime PE (.exe, .dll, and native .node) backfill signing + verification under --require-sign
    const winDir = join(work, 'win-unpacked');
    const winRes = join(winDir, 'resources');
    mkdirSync(join(winRes, 'daemon-runtime', 'bin'), { recursive: true });
    mkdirSync(join(winRes, 'daemon-runtime', 'package', 'dist', 'src'), { recursive: true });
    mkdirSync(join(winRes, 'daemon-runtime', 'package', 'node_modules', 'extra'), { recursive: true });
    mkdirSync(join(winRes, 'daemon-runtime', 'package', 'node_modules', 'node-pty', 'prebuilds', 'win32-x64'), { recursive: true });
    writeFileSync(join(winDir, 'IM.codes.exe'), 'MZ-app');
    writeFileSync(join(winRes, 'imcodes.exe'), 'MZ-daemon');
    writeFileSync(join(winRes, 'daemon-runtime', 'node.exe'), 'MZ-node');
    writeFileSync(join(winRes, 'daemon-runtime', 'package', 'dist', 'src', 'index.js'), '// entry\n');
    writeFileSync(join(winRes, 'daemon-runtime', 'bin', 'imcodes.cmd'), '@ECHO off\r\necho 2026.12.1\r\n');
    const helperDllPath = join(winRes, 'daemon-runtime', 'package', 'node_modules', 'extra', 'helper.dll');
    const ptyNodePath = join(winRes, 'daemon-runtime', 'package', 'node_modules', 'node-pty', 'prebuilds', 'win32-x64', 'pty.node');
    writeFileSync(helperDllPath, 'MZ-dll');
    writeFileSync(ptyNodePath, 'MZ-pty-node');

    const winExecStub = (_cmd: string, args: string[]) => {
      if (args.includes('--version')) return '2026.12.1\n';
      if (args.includes('bind')) return 'Usage: imcodes bind <url>\n';
      return '';
    };
    const azureWinEnv = {
      SystemRoot: 'C:\\Windows',
      IMCODES_WINDOWS_SIGNING_MODE: 'azure',
      IMCODES_AZURE_SIGNING_DLIB_PATH: 'C:\\tools\\Azure.CodeSigning.Dlib.dll',
      IMCODES_AZURE_SIGNING_METADATA_PATH: 'C:\\temp\\metadata.json',
      AZURE_CLIENT_ID: 'cid',
      AZURE_TENANT_ID: 'tid',
      AZURE_CLIENT_SECRET: 'secret',
    };

    expect(() =>
      verifyPackagedWindowsDir(winDir, {
        requireDaemonRuntime: true,
        requireSign: true,
        execFn: winExecStub,
        env: {},
      }),
    ).toThrow(/--require-sign/);

    // Counterexample: unsigned .node native addon in daemon-runtime blocks verifyPackagedWindowsDir under requireSign
    expect(() =>
      verifyPackagedWindowsDir(winDir, {
        requireDaemonRuntime: true,
        requireSign: true,
        execFn: (_cmd: string, args: string[]) => {
          if (args.includes('Verify') && args.includes(ptyNodePath)) {
            throw new Error('Windows release-artifact Authenticode verification failed: NotSigned');
          }
          return winExecStub(_cmd, args);
        },
        env: azureWinEnv,
      }),
    ).toThrow(/Authenticode verification failed/);

    // ensureWindowsStagedDaemonRuntimeSigned preserves already-signed .exe/.dll and backfill-signs unsigned .node
    const signedBackfillSet = new Set<string>();
    const backfillSignCalls: string[][] = [];
    const backfillReport = ensureWindowsStagedDaemonRuntimeSigned({
      daemonRuntimeDir: join(winRes, 'daemon-runtime'),
      requireSign: true,
      execFn: (_cmd: string, args: string[]) => {
        const artifact = args[args.indexOf('-ArtifactPath') + 1]!;
        if (args.includes('Verify')) {
          if (artifact === ptyNodePath && !signedBackfillSet.has(artifact)) {
            throw new Error('NotSigned');
          }
          return '';
        }
        if (args.includes('Sign')) {
          backfillSignCalls.push(args);
          signedBackfillSet.add(artifact);
          return '';
        }
        return '';
      },
      env: azureWinEnv,
    });
    expect(backfillReport).toEqual({ signedCount: 1, preservedCount: 2, totalPeCount: 3 });
    expect(backfillSignCalls).toHaveLength(1);
    expect(backfillSignCalls[0]).toContain(ptyNodePath);

    // After .node is signed, verifyPackagedWindowsDir verifies node.exe, helper.dll, AND pty.node
    const winVerifyArgs: string[][] = [];
    verifyPackagedWindowsDir(winDir, {
      requireDaemonRuntime: true,
      requireSign: true,
      execFn: (cmd: string, args: string[]) => {
        winVerifyArgs.push(args);
        if (args.includes('Verify')) {
          const artifact = args[args.indexOf('-ArtifactPath') + 1]!;
          if (artifact === ptyNodePath && !signedBackfillSet.has(artifact)) {
            throw new Error('NotSigned');
          }
        }
        return winExecStub(cmd, args);
      },
      env: azureWinEnv,
    });
    const verifiedWinPaths = winVerifyArgs
      .filter((a) => a.includes('Verify'))
      .map((a) => a[a.indexOf('-ArtifactPath') + 1]);
    expect(verifiedWinPaths).toContain(join(winRes, 'daemon-runtime', 'node.exe'));
    expect(verifiedWinPaths).toContain(helperDllPath);
    expect(verifiedWinPaths).toContain(ptyNodePath);
  });

  it('binds --fetch-edge and --fetch-daemon-runtime to an immutable manifest snapshot even when remote R2 rolls mid-build', async () => {
    const work = makeTempDir('imcodes-manifest-snapshot-');
    const createArchive = async (name: string, ver: string) => {
      const stage = join(work, `stage-${name}`);
      mkdirSync(join(stage, 'bin'), { recursive: true });
      mkdirSync(join(stage, 'package', 'dist', 'src'), { recursive: true });
      writeFileSync(join(stage, 'package', 'package.json'), JSON.stringify({ name: 'imcodes', version: ver }));
      writeFileSync(join(stage, 'package', 'dist', 'src', 'index.js'), `// ${ver}\n`);
      writeFileSync(join(stage, 'bin', 'node'), '#!/bin/sh\necho ok\n', { mode: 0o755 });
      writeFileSync(join(stage, 'bin', 'imcodes'), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${ver}"; fi\n`, { mode: 0o755 });
      const archivePath = join(work, `${name}.tar.gz`);
      await createArchiveFromDir(stage, archivePath, 'tar.gz');
      const bytes = readFileSync(archivePath);
      return { bytes, sha256: createHash('sha256').update(bytes).digest('hex'), sizeBytes: bytes.byteLength, fileName: `${name}.tar.gz` };
    };

    const rtArmV1 = await createArchive('rt-arm-v1', '2026.12.1-dev.1');
    const rtX64V1 = await createArchive('rt-x64-v1', '2026.12.1-dev.1');
    const rtArmV2 = await createArchive('rt-arm-v2', '2026.12.2-dev.2');
    const edgeWinV1 = Buffer.from('MZ-edge-v1');
    const edgeWinV1Sha = createHash('sha256').update(edgeWinV1).digest('hex');
    const edgeWinV2 = Buffer.from('MZ-edge-v2');
    const edgeWinV2Sha = createHash('sha256').update(edgeWinV2).digest('hex');

    const manifestV1 = {
      schemaVersion: 1,
      version: '2026.12.1-dev.1',
      artifacts: {
        'node:win:x64:edge': {
          version: '2026.12.1-dev.1', assetFilename: 'imcodes-edge-v1.exe', sha256: edgeWinV1Sha, sizeBytes: edgeWinV1.byteLength,
        },
        'node-macos-app:mac:universal:edge': {
          version: '2026.12.1-dev.1', assetFilename: 'imcodes-node-macos-app-v1.zip', sha256: 'a'.repeat(64), sizeBytes: 10,
        },
        'daemon-runtime:win:x64': {
          version: '2026.12.1-dev.1', assetFilename: 'rt-win-v1.zip', sha256: 'b'.repeat(64), sizeBytes: 10,
        },
        'daemon-runtime:mac:arm64': {
          version: '2026.12.1-dev.1', relativePath: rtArmV1.fileName, assetFilename: rtArmV1.fileName, sha256: rtArmV1.sha256, sizeBytes: rtArmV1.sizeBytes,
        },
        'daemon-runtime:mac:x64': {
          version: '2026.12.1-dev.1', relativePath: rtX64V1.fileName, assetFilename: rtX64V1.fileName, sha256: rtX64V1.sha256, sizeBytes: rtX64V1.sizeBytes,
        },
      },
    };
    const manifestV2 = {
      ...manifestV1,
      version: '2026.12.2-dev.2',
      artifacts: {
        ...manifestV1.artifacts,
        'node:win:x64:edge': {
          version: '2026.12.2-dev.2', assetFilename: 'imcodes-edge-v2.exe', sha256: edgeWinV2Sha, sizeBytes: edgeWinV2.byteLength,
        },
        'daemon-runtime:mac:arm64': {
          version: '2026.12.2-dev.2', relativePath: rtArmV2.fileName, assetFilename: rtArmV2.fileName, sha256: rtArmV2.sha256, sizeBytes: rtArmV2.sizeBytes,
        },
      },
    };

    const snapshotPath = join(work, 'release-artifacts-manifest.snapshot.json');
    writeFileSync(snapshotPath, JSON.stringify(manifestV1));
    expect(parseBuildPcAppArgs(['--fetch-edge', '--manifest-file', snapshotPath]).manifestFile).toBe(resolve(snapshotPath));

    // Simulate remote R2 rolling to manifestV2 right after check-shell saved snapshotPath!
    const rollingFetch = vi.fn(async (url: string) => {
      if (url.endsWith('/release-artifacts-manifest.json')) {
        return new Response(JSON.stringify(manifestV2), { status: 200 });
      }
      if (url.endsWith('/imcodes-edge-v1.exe')) {
        return new Response(edgeWinV1, { status: 200 });
      }
      if (url.endsWith(`/${rtArmV1.fileName}`)) {
        return new Response(rtArmV1.bytes, { status: 200 });
      }
      if (url.endsWith(`/${rtX64V1.fileName}`)) {
        return new Response(rtX64V1.bytes, { status: 200 });
      }
      return new Response('', { status: 404, statusText: 'Not Found' });
    }) as unknown as typeof fetch;

    const fetchedEdge = await fetchVerifiedEdgeArtifactsForPcApp({
      channel: 'dev',
      platform: 'win32',
      outDir: join(work, 'out-edge'),
      manifestFile: snapshotPath,
      fetchFn: rollingFetch,
      retryDelayMs: 0,
    });
    const fetchedRuntime = await fetchVerifiedDaemonRuntimeFromR2({
      channel: 'dev',
      platform: 'darwin',
      outDir: join(work, 'out-rt'),
      manifestFile: snapshotPath,
      fetchFn: rollingFetch,
      hostPlatform: 'linux',
      retryDelayMs: 0,
    });
    expect(fetchedEdge.sha256).toBe(edgeWinV1Sha);
    expect(fetchedRuntime.version).toBe('2026.12.1-dev.1');
    expect(fetchedEdge.bundledArtifactsSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(fetchedRuntime.bundledArtifactsSha256).toBe(fetchedEdge.bundledArtifactsSha256);
    // Remote release-artifacts-manifest.json (v2) was never consulted when manifestFile was supplied
    expect(rollingFetch.mock.calls.some(([url]) => String(url).endsWith('/release-artifacts-manifest.json'))).toBe(false);

    // Without manifestFile (check-shell fail-open recovery), live fetch returns the v2 bundledArtifactsSha256
    const liveEdge = await fetchVerifiedEdgeArtifactsForPcApp({
      channel: 'dev',
      platform: 'win32',
      outDir: join(work, 'out-edge-live'),
      fetchFn: vi.fn(async (url: string) => {
        if (String(url).endsWith('/release-artifacts-manifest.json')) {
          return new Response(JSON.stringify(manifestV2), { status: 200 });
        }
        if (String(url).endsWith('/imcodes-edge-v2.exe')) {
          return new Response(edgeWinV2, { status: 200 });
        }
        return new Response('', { status: 404 });
      }) as unknown as typeof fetch,
      retryDelayMs: 0,
    });
    expect(liveEdge.sha256).toBe(edgeWinV2Sha);
    expect(liveEdge.bundledArtifactsSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(liveEdge.bundledArtifactsSha256).not.toBe(fetchedEdge.bundledArtifactsSha256);
  });

  it('merges universal macOS bin/opencode with lipo+codesign, configures nested mac.binaries, and verifies layout/codesign', async () => {
    const work = mkdtempSync(join(tmpdir(), 'imcodes-pcapp-oc-'));
    tempDirs.push(work);

    const makeMacRuntime = (root: string, archMagicByte: number, withOpencode = true) => {
      mkdirSync(join(root, 'bin'), { recursive: true });
      mkdirSync(join(root, 'package', 'dist', 'src'), { recursive: true });
      writeFileSync(join(root, 'package', 'dist', 'src', 'index.js'), '// entry\n');
      writeFileSync(join(root, 'bin', 'imcodes'), '#!/bin/sh\necho "0.1.0"\n', { mode: 0o755 });
      writeFileSync(join(root, 'bin', 'node'), Buffer.from([0xcf, 0xfa, 0xed, 0xfe, archMagicByte]), { mode: 0o755 });
      if (withOpencode) {
        writeFileSync(join(root, 'bin', 'opencode'), Buffer.from([0xcf, 0xfa, 0xed, 0xfe, archMagicByte + 0x10]), { mode: 0o755 });
      }
      return root;
    };

    const armDir = makeMacRuntime(join(work, 'arm64'), 1, true);
    const x64Dir = makeMacRuntime(join(work, 'x64'), 2, true);
    const outDir = join(work, 'universal');
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const fatPaths = new Set<string>();

    mergeUniversalMacosDaemonRuntime({
      arm64Dir: armDir,
      x64Dir,
      outDir,
      requireSign: true,
      env: { IMCODES_MACOS_SIGNING_IDENTITY: 'b'.repeat(40) },
      execFn: (cmd: string, args: string[]) => {
        calls.push({ cmd, args });
        if (cmd === 'lipo' && args[0] === '-archs') {
          const target = String(args[1]);
          if (fatPaths.has(target)) return 'arm64 x86_64\n';
          return target.startsWith(outDir) ? 'arm64\n' : 'x86_64\n';
        }
        if (cmd === 'lipo' && args[0] === '-create') {
          const outIdx = args.indexOf('-output');
          const tmpOut = args[outIdx + 1]!;
          writeFileSync(tmpOut, Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00]), { mode: 0o755 });
          fatPaths.add(tmpOut.replace(/\.universal\.tmp$/u, ''));
        }
        return Buffer.alloc(0);
      },
    });

    // Both bin/node and bin/opencode were fat-merged and signed with hardened runtime + entitlements
    const mergedOpencode = join(outDir, 'bin', 'opencode');
    const mergedNode = join(outDir, 'bin', 'node');
    expect(existsSync(mergedOpencode)).toBe(true);
    expect(calls.some((c) => c.cmd === 'lipo' && c.args[0] === '-create' && c.args.includes(mergedOpencode))).toBe(true);
    expect(calls.some((c) => c.cmd === 'codesign' && c.args.includes('--options') && c.args.includes('runtime') && c.args.includes(mergedOpencode))).toBe(true);
    expect(calls.some((c) => c.cmd === 'codesign' && c.args.includes('--options') && c.args.includes('runtime') && c.args.includes(mergedNode))).toBe(true);

    // P0 counterexample: identical/single-arch thin bin/opencode in both slices MUST fail closed before signing
    const sameArmSliceDir1 = makeMacRuntime(join(work, 'same-slice-arm'), 1, false);
    const sameArmSliceDir2 = makeMacRuntime(join(work, 'same-slice-x64'), 2, false);
    const thinArmOpencode = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x11]);
    writeFileSync(join(sameArmSliceDir1, 'bin', 'opencode'), thinArmOpencode, { mode: 0o755 });
    writeFileSync(join(sameArmSliceDir2, 'bin', 'opencode'), thinArmOpencode, { mode: 0o755 });
    const thinFailCalls: Array<{ cmd: string; args: string[] }> = [];
    const thinFailFatPaths = new Set<string>();
    expect(() =>
      mergeUniversalMacosDaemonRuntime({
        arm64Dir: sameArmSliceDir1,
        x64Dir: sameArmSliceDir2,
        outDir: join(work, 'universal-thin-reject'),
        requireSign: true,
        env: { IMCODES_MACOS_SIGNING_IDENTITY: 'b'.repeat(40) },
        execFn: (cmd: string, args: string[]) => {
          thinFailCalls.push({ cmd, args });
          if (cmd === 'lipo' && args[0] === '-archs') {
            const target = String(args[1]);
            if (target.endsWith(join('bin', 'opencode'))) return 'arm64\n';
            if (thinFailFatPaths.has(target)) return 'arm64 x86_64\n';
            return target.startsWith(sameArmSliceDir2) ? 'x86_64\n' : 'arm64\n';
          }
          if (cmd === 'lipo' && args[0] === '-create') {
            const tmpOut = args[args.indexOf('-output') + 1]!;
            writeFileSync(tmpOut, Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00]), { mode: 0o755 });
            thinFailFatPaths.add(tmpOut.replace(/\.universal\.tmp$/u, ''));
          }
          return Buffer.alloc(0);
        },
      }),
    ).toThrow(/bin\/opencode is missing required architecture\(s\) \[x86_64\]; found \[arm64\]/);
    expect(thinFailCalls.some((c) => c.cmd === 'codesign')).toBe(false);

    // Pre-merged fat inputs containing both [arm64, x86_64] in bin/opencode & bin/node pass without redundant lipo -create
    const preFatDir1 = makeMacRuntime(join(work, 'prefat-1'), 1, true);
    const preFatDir2 = makeMacRuntime(join(work, 'prefat-2'), 2, true);
    const alreadyFatBytes = Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x42]);
    writeFileSync(join(preFatDir1, 'bin', 'opencode'), alreadyFatBytes, { mode: 0o755 });
    writeFileSync(join(preFatDir2, 'bin', 'opencode'), alreadyFatBytes, { mode: 0o755 });
    const preFatCalls: Array<{ cmd: string; args: string[] }> = [];
    const preFatOut = join(work, 'universal-prefat');
    const preFatMerged = new Set<string>();
    mergeUniversalMacosDaemonRuntime({
      arm64Dir: preFatDir1,
      x64Dir: preFatDir2,
      outDir: preFatOut,
      requireSign: true,
      env: { IMCODES_MACOS_SIGNING_IDENTITY: 'b'.repeat(40) },
      execFn: (cmd: string, args: string[]) => {
        preFatCalls.push({ cmd, args });
        if (cmd === 'lipo' && args[0] === '-archs') {
          const target = String(args[1]);
          if (target.endsWith(join('bin', 'opencode')) || preFatMerged.has(target)) return 'arm64 x86_64\n';
          return target.startsWith(preFatOut) ? 'arm64\n' : 'x86_64\n';
        }
        if (cmd === 'lipo' && args[0] === '-create') {
          const tmpOut = args[args.indexOf('-output') + 1]!;
          writeFileSync(tmpOut, Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00]), { mode: 0o755 });
          preFatMerged.add(tmpOut.replace(/\.universal\.tmp$/u, ''));
        }
        return Buffer.alloc(0);
      },
    });
    expect(preFatCalls.some((c) => c.cmd === 'lipo' && c.args[0] === '-create' && c.args.includes(join(preFatOut, 'bin', 'opencode')))).toBe(false);
    expect(preFatCalls.some((c) => c.cmd === 'codesign' && c.args.includes(join(preFatOut, 'bin', 'opencode')))).toBe(true);

    // Prebuilt universal runtime validation rejects single-arch bin/opencode & non-Mach-O scripts
    expect(() =>
      assertUniversalMacosDaemonRuntimeBinaries(sameArmSliceDir1, {
        execFn: (_cmd: string, args: string[]) => (String(args[1]).endsWith(join('bin', 'node')) ? 'arm64 x86_64\n' : 'arm64\n'),
      }),
    ).toThrow(/bin\/opencode is missing required architecture\(s\) \[x86_64\]/);
    const dummyNodeExe = join(work, 'prebuilt-node-exe');
    const dummyTmuxDir = join(work, 'prebuilt-tmux');
    writeFileSync(dummyNodeExe, '#!/bin/sh\n', { mode: 0o755 });
    mkdirSync(dummyTmuxDir, { recursive: true });
    await expect(
      runBuildPcApp(
        {
          platform: 'darwin',
          arch: 'universal',
          daemonRuntimeDir: sameArmSliceDir1,
          stageDir: join(work, 'prebuilt-stage'),
          outDir: join(work, 'prebuilt-out'),
          nodeExe: dummyNodeExe,
          tmuxDir: dummyTmuxDir,
          skipBuild: true,
        },
        {
          platform: 'darwin',
          execFn: (cmd: string, args: string[]) => {
            if (cmd === 'lipo' && args[0] === '-archs') {
              return String(args[1]).endsWith(join('bin', 'node')) ? 'arm64 x86_64\n' : 'arm64\n';
            }
            return Buffer.alloc(0);
          },
          env: {},
        },
      ),
    ).rejects.toThrow(/bin\/opencode is missing required architecture\(s\) \[x86_64\]/);

    // Asymmetric presence between arm64 and x64 slices fails closed
    const armNoOc = makeMacRuntime(join(work, 'arm64-no-oc'), 1, false);
    expect(() =>
      mergeUniversalMacosDaemonRuntime({
        arm64Dir: armNoOc,
        x64Dir,
        outDir: join(work, 'universal-mismatch'),
      }),
    ).toThrow(/universal merge opencode mismatch/);

    // electron-builder mac.binaries includes PC_APP_MAC_DAEMON_RUNTIME_OPENCODE only when staged
    const macStageWithOc = join(work, 'mac-stage-with-oc');
    makeMacRuntime(join(macStageWithOc, 'daemon-runtime'), 1, true);
    const cfgWithOc = createPcAppElectronBuilderConfig({
      platform: 'darwin',
      macArch: 'universal',
      macStageDir: macStageWithOc,
      env: {},
    });
    expect(cfgWithOc.mac.binaries).toContain(PC_APP_MAC_DAEMON_RUNTIME_OPENCODE);

    const macStageNoOc = join(work, 'mac-stage-no-oc');
    makeMacRuntime(join(macStageNoOc, 'daemon-runtime'), 1, false);
    const cfgNoOc = createPcAppElectronBuilderConfig({
      platform: 'darwin',
      macArch: 'universal',
      macStageDir: macStageNoOc,
      env: {},
    });
    expect(cfgNoOc.mac.binaries).not.toContain(PC_APP_MAC_DAEMON_RUNTIME_OPENCODE);

    // assertBundledDaemonRuntimeLayout + verifyPackagedDaemonRuntime + verifyPackagedMacosApp check bin/opencode & codesign
    expect(assertBundledDaemonRuntimeLayout(outDir, 'darwin', { requireOpencode: true }).opencodeCli).toBe(mergedOpencode);
    expect(() => assertBundledDaemonRuntimeLayout(armNoOc, 'darwin', { requireOpencode: true })).toThrow(/OpenCode CLI missing/);

    const appPath = join(work, 'IM.codes.app');
    const resourcesDir = join(appPath, 'Contents', 'Resources');
    mkdirSync(join(resourcesDir, 'bin'), { recursive: true });
    mkdirSync(join(resourcesDir, 'terminfo'), { recursive: true });
    mkdirSync(join(resourcesDir, 'licenses'), { recursive: true });
    writeFileSync(join(resourcesDir, 'imcodes'), '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(join(resourcesDir, 'imcodes-speech'), '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(join(resourcesDir, 'bin', 'tmux'), '#!/bin/sh\n', { mode: 0o755 });
    for (const term of BUNDLED_TMUX_REQUIRED_TERMS) {
      const termDir = join(resourcesDir, 'terminfo', term[0]!);
      mkdirSync(termDir, { recursive: true });
      writeFileSync(join(termDir, term), 'compiled-terminfo');
    }
    for (const pkg of Object.values(BUNDLED_TMUX_SOURCES)) {
      writeFileSync(join(resourcesDir, 'licenses', pkg.licenseOutFilename), 'license');
    }
    cpSync(outDir, join(resourcesDir, 'daemon-runtime'), { recursive: true });
    const verifyCalls: Array<{ cmd: string; args: string[] }> = [];
    const verifiedApp = verifyPackagedMacosApp(appPath, {
      requireDaemonRuntime: true,
      execFn: (cmd: string, args: string[]) => {
        verifyCalls.push({ cmd, args });
        if (cmd.endsWith('lipo')) return 'arm64 x86_64\n';
        if (cmd.endsWith('codesign')) return '';
        if (cmd.endsWith('otool')) {
          return `${args[args.length - 1]}:\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1319.0.0)\n`;
        }
        if (args[0] === '--version') return '0.1.2\n';
        if (args[0] === 'bind' && args[1] === '--help') return 'Usage: imcodes bind\n';
        return '';
      },
    });
    expect(verifiedApp.daemonRuntime?.opencodeCli).toBe(join(resourcesDir, 'daemon-runtime', 'bin', 'opencode'));
    expect(verifyCalls.some((c) => c.cmd === 'codesign' && c.args.includes('--verify') && c.args.includes(join(resourcesDir, 'daemon-runtime', 'bin', 'opencode')))).toBe(true);
    expect(verifyCalls.some((c) => c.cmd === 'lipo' && c.args[0] === '-archs' && c.args[1] === join(resourcesDir, 'daemon-runtime', 'bin', 'opencode'))).toBe(true);

    // verifyPackagedMacosApp rejects packaged universal .app when bin/opencode is missing x86_64 slice
    expect(() =>
      verifyPackagedMacosApp(appPath, {
        requireDaemonRuntime: true,
        execFn: (cmd: string, args: string[]) => {
          if (cmd === 'lipo' && String(args[1]).endsWith(join('bin', 'opencode'))) return 'arm64\n';
          if (cmd.endsWith('lipo')) return 'arm64 x86_64\n';
          if (cmd.endsWith('codesign')) return '';
          if (cmd.endsWith('otool')) {
            return `${args[args.length - 1]}:\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1319.0.0)\n`;
          }
          if (args[0] === '--version') return '0.1.2\n';
          if (args[0] === 'bind' && args[1] === '--help') return 'Usage: imcodes bind\n';
          return '';
        },
      }),
    ).toThrow(/bin\/opencode is missing required architecture\(s\) \[x86_64\]/);
  });

  it('retries transient TSA codesign failures via PATH shim on darwin, preserves spaces/exit codes, and restores PATH + temp dir', async () => {
    const work = mkdtempSync(join(tmpdir(), 'pc-app-codesign-shim-test-'));
    tempDirs.push(work);

    // 1. Recursion guard checks and default binary contract (including symlink/dir/realpath/wrapper aliases)
    expect(DEFAULT_MACOS_CODESIGN_BIN).toBe('/usr/bin/codesign');
    expect(resolveCodesignToolPath({})).toBe('/usr/bin/codesign');
    expect(() => resolveCodesignToolPath({ IMCODES_CODESIGN_BIN: 'codesign' })).toThrow(/recursion/i);
    expect(() =>
      resolveCodesignToolPath({
        IMCODES_CODESIGN_BIN: join(work, 'shim-bin', 'codesign'),
        IMCODES_CODESIGN_SHIM_DIR: join(work, 'shim-bin'),
      }),
    ).toThrow(/recursive/i);

    const shimLinkTargetDir = join(work, 'real-dir');
    mkdirSync(shimLinkTargetDir, { recursive: true });
    const shimDirAlias = join(work, 'alias-dir');
    symlinkSync(shimLinkTargetDir, shimDirAlias);
    expect(() =>
      resolveCodesignToolPath({
        IMCODES_CODESIGN_BIN: join(shimLinkTargetDir, 'codesign'),
        IMCODES_CODESIGN_SHIM_DIR: shimDirAlias,
      }),
    ).toThrow(/recursive/i);

    const directShimSymlink = join(work, 'shim-mjs-alias');
    symlinkSync(MACOS_CODESIGN_RETRY_SHIM_SCRIPT, directShimSymlink);
    expect(() => resolveCodesignToolPath({ IMCODES_CODESIGN_BIN: directShimSymlink })).toThrow(/recursive/i);

    // 2. End-to-end executable shim wrapper inside PATH handles transient TSA errors & args with spaces
    const fakeBinDir = join(work, 'fake-codesign');
    mkdirSync(fakeBinDir, { recursive: true });
    const fakeCodesignJs = join(fakeBinDir, 'fake-codesign.mjs');
    const fakeCodesignPath = join(fakeBinDir, 'fake-codesign');
    const argvLogPath = join(work, 'argv-log.json');
    const statePath = join(work, 'state.json');
    writeFileSync(
      fakeCodesignJs,
      [
        'import fs from "node:fs";',
        `const logPath = ${JSON.stringify(argvLogPath)};`,
        `const statePath = ${JSON.stringify(statePath)};`,
        'const state = JSON.parse(fs.readFileSync(statePath, "utf8"));',
        'state.calls += 1;',
        'fs.writeFileSync(statePath, JSON.stringify(state), "utf8");',
        'const existing = fs.existsSync(logPath) ? JSON.parse(fs.readFileSync(logPath, "utf8")) : [];',
        'existing.push(process.argv.slice(2));',
        'fs.writeFileSync(logPath, JSON.stringify(existing), "utf8");',
        'if (state.mode === "tsa-unavailable" && state.calls === 1) {',
        '  process.stderr.write(`${process.argv.at(-1)}: The timestamp service is not available.\\n`);',
        '  process.exit(1);',
        '}',
        'if (state.mode === "tsa-not-found" && state.calls === 1) {',
        '  process.stderr.write(`${process.argv.at(-1)}: A timestamp was expected but was not found.\\n`);',
        '  process.exit(1);',
        '}',
        'if (state.mode === "permanent-fail") {',
        '  process.stderr.write("error: no identity found\\n");',
        '  process.exit(3);',
        '}',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      fakeCodesignPath,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeCodesignJs)} "$@"\n`,
      { mode: 0o755 },
    );
    chmodSync(fakeCodesignPath, 0o755);
    const fastShimScript = join(work, 'fast-shim.mjs');
    writeFileSync(
      fastShimScript,
      [
        `import { runMacosCodesignRetryShim } from ${JSON.stringify(MACOS_CODESIGN_RETRY_SHIM_SCRIPT)};`,
        'try {',
        '  runMacosCodesignRetryShim(process.argv.slice(2), process.env, { retryDelaysSeconds: [0, 0, 0, 0] });',
        '} catch (err) {',
        '  const s = err && typeof err === "object" ? err.status : undefined;',
        '  process.exit(typeof s === "number" && s > 0 ? s : 1);',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );

    const appWithSpaces = join(work, 'Open Computer Use.app');
    mkdirSync(appWithSpaces, { recursive: true });
    const customEnv: Record<string, string | undefined> = {
      PATH: process.env.PATH,
      IMCODES_CODESIGN_BIN: fakeCodesignPath,
    };

    for (const mode of ['tsa-unavailable', 'tsa-not-found']) {
      writeFileSync(statePath, JSON.stringify({ mode, calls: 0 }), 'utf8');
      if (existsSync(argvLogPath)) rmSync(argvLogPath);

      let observedShimDir = '';
      await withMacosCodesignRetryShim(
        'darwin',
        async ({ shimDir }: { shimDir: string }) => {
          observedShimDir = shimDir;
          expect(customEnv.PATH?.startsWith(`${shimDir}:`)).toBe(true);
          const execResult = spawnSync(
            'codesign',
            ['--force', '--timestamp', '--sign', 'Developer ID', appWithSpaces],
            { env: customEnv as NodeJS.ProcessEnv, encoding: 'utf8' },
          );
          expect(execResult.status, execResult.stderr).toBe(0);
          expect(execResult.stderr).toContain('transient TSA failure; retry 2/5');
        },
        { env: customEnv, shimScriptPath: fastShimScript },
      );

      expect(customEnv.PATH).toBe(process.env.PATH);
      expect(existsSync(observedShimDir)).toBe(false);
      expect(JSON.parse(readFileSync(statePath, 'utf8')).calls).toBe(2);
      expect(JSON.parse(readFileSync(argvLogPath, 'utf8'))).toEqual([
        ['--force', '--timestamp', '--sign', 'Developer ID', appWithSpaces],
        ['--force', '--timestamp', '--sign', 'Developer ID', appWithSpaces],
      ]);
    }

    // 3. Fast-fail on permanent errors, ad-hoc (--sign - / -s -), and --verify without retry
    for (const [mode, args, expectedStatus] of [
      ['permanent-fail', ['--force', '--timestamp', '--sign', 'BAD', appWithSpaces], 3],
      ['tsa-not-found', ['--force', '--timestamp', '--sign', '-', appWithSpaces], 1],
      ['tsa-unavailable', ['--verify', '--deep', '--strict', '--timestamp', appWithSpaces], 1],
    ] as const) {
      writeFileSync(statePath, JSON.stringify({ mode, calls: 0 }), 'utf8');
      await withMacosCodesignRetryShim(
        'darwin',
        async () => {
          const execResult = spawnSync('codesign', [...args], {
            env: customEnv as NodeJS.ProcessEnv,
            encoding: 'utf8',
          });
          expect(execResult.status).toBe(expectedStatus);
          expect(execResult.stderr).not.toContain('transient TSA failure; retry');
        },
        { env: customEnv, shimScriptPath: fastShimScript },
      );
      expect(JSON.parse(readFileSync(statePath, 'utf8')).calls).toBe(1);
    }

    // 4. Restores PATH & removes temp dir when fn throws (preserves system default search path while unset PATH is overridden)
    const emptyEnv: Record<string, string | undefined> = {};
    let thrownShimDir = '';
    await expect(
      withMacosCodesignRetryShim(
        'darwin',
        async ({ shimDir, shimPath }: { shimDir: string; shimPath: string }) => {
          thrownShimDir = shimDir;
          expect(emptyEnv.PATH).toBe(`${shimDir}:${DEFAULT_DARWIN_SYSTEM_PATH}`);
          expect(spawnSync('sleep', ['0'], { env: emptyEnv as NodeJS.ProcessEnv }).status).toBe(0);

          // Realpath / symlink / wrapper-marker aliases must be rejected by resolveCodesignToolPath
          const physicalWrapper = realpathSync(shimPath);
          const wrapperSymlink = join(work, 'wrapper-symlink');
          symlinkSync(physicalWrapper, wrapperSymlink);
          expect(() =>
            resolveCodesignToolPath({
              IMCODES_CODESIGN_BIN: physicalWrapper,
              IMCODES_CODESIGN_SHIM_DIR: shimDir,
            }),
          ).toThrow(/recursive/i);
          expect(() =>
            resolveCodesignToolPath({
              IMCODES_CODESIGN_BIN: wrapperSymlink,
              IMCODES_CODESIGN_SHIM_DIR: shimDir,
            }),
          ).toThrow(/recursive/i);
          expect(() =>
            resolveCodesignToolPath({
              IMCODES_CODESIGN_BIN: physicalWrapper,
            }),
          ).toThrow(/recursive/i);
          expect(() =>
            resolveCodesignToolPath({
              IMCODES_CODESIGN_BIN: wrapperSymlink,
            }),
          ).toThrow(/recursive/i);

          throw new Error('simulated electron-builder boom');
        },
        { env: emptyEnv },
      ),
    ).rejects.toThrow(/simulated electron-builder boom/);
    expect(Object.prototype.hasOwnProperty.call(emptyEnv, 'PATH')).toBe(false);
    expect(existsSync(thrownShimDir)).toBe(false);

    // 5. Non-darwin builds do not modify PATH or inject shim
    const winEnv: Record<string, string | undefined> = { PATH: '/usr/bin' };
    let winPayload: unknown = 'unset';
    await withMacosCodesignRetryShim(
      'win32',
      async (arg: unknown) => {
        winPayload = arg;
        expect(winEnv.PATH).toBe('/usr/bin');
      },
      { env: winEnv },
    );
    expect(winPayload).toBeUndefined();
    expect(winEnv.PATH).toBe('/usr/bin');

    // 6. Real runBuildPcApp wires shim onto process.env.PATH for darwin electronBuilderBuildFn and cleans up after failure
    const darBin = join(work, 'imcodes');
    const darTmux = createTmuxFixture(join(work, 'tmux-darwin-shim'));
    const darSpeech = join(work, 'imcodes-speech');
    const darOut = join(work, 'dar-out');
    mkdirSync(darOut, { recursive: true });
    writeFileSync(darBin, '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(darSpeech, '#!/bin/sh\n', { mode: 0o755 });
    const origPath = process.env.PATH;
    let buildPathPrefix = '';
    await expect(
      runBuildPcApp(
        {
          platform: 'darwin',
          arch: 'universal',
          version: '0.1.79',
          nodeExe: darBin,
          tmuxDir: darTmux,
          outDir: darOut,
          stageDir: join(work, 'dar-stage-shim'),
          skipBuild: true,
        },
        {
          platform: 'darwin',
          ensureBuiltNodeExeFn: () => darBin,
          ensureBuiltDaemonRuntimeFn: () => null,
          ensureBuiltBundledTmuxFn: async () => darTmux,
          buildMacosSpeechHelperFn: () => darSpeech,
          buildMacosVisionOcrHelperFn: () => undefined,
          buildMacosSpeechMlxHelperFn: () => null,
          electronBuilderBuildFn: async () => {
            const firstPathEntry = (process.env.PATH ?? '').split(':')[0] ?? '';
            buildPathPrefix = firstPathEntry;
            expect(existsSync(join(firstPathEntry, 'codesign'))).toBe(true);
            throw new Error('builder aborted');
          },
        },
      ),
    ).rejects.toThrow(/builder aborted/);
    expect(process.env.PATH).toBe(origPath);
    expect(buildPathPrefix).toContain('imcodes-codesign-shim-');
    expect(existsSync(buildPathPrefix)).toBe(false);
  });

  it('forwards IMCODES_MACOS_KEYCHAIN_PATH via --keychain in runMacosCodesignRetryShim only for real signing calls', () => {
    const seen: string[][] = [];
    const kc = '/tmp/pc-app-job/signing.keychain-db';
    const sha1 = 'B'.repeat(40);
    const deps = {
      codesignBin: '/usr/bin/codesign',
      run: (_tool: string, args: string[]) => {
        seen.push(args);
        return '';
      },
    };
    runMacosCodesignRetryShim(['--force', '--timestamp', '--sign', sha1, '/tmp/My.app'], {
      IMCODES_MACOS_KEYCHAIN_PATH: kc,
    }, deps);
    runMacosCodesignRetryShim(['--force', '--sign', '-', '/tmp/My.app'], {
      IMCODES_MACOS_KEYCHAIN_PATH: kc,
    }, deps);
    runMacosCodesignRetryShim(['--verify', '--deep', '--strict', '/tmp/My.app'], {
      IMCODES_MACOS_KEYCHAIN_PATH: kc,
    }, deps);
    runMacosCodesignRetryShim(['--force', '--timestamp', '--sign', sha1, '/tmp/My.app'], {}, deps);

    expect(seen[0]).toEqual(['--force', '--timestamp', '--sign', sha1, '--keychain', kc, '/tmp/My.app']);
    expect(seen[1]).toEqual(['--force', '--sign', '-', '/tmp/My.app']);
    expect(seen[2]).toEqual(['--verify', '--deep', '--strict', '/tmp/My.app']);
    expect(seen[3]).toEqual(['--force', '--timestamp', '--sign', sha1, '/tmp/My.app']);
  });

  it('strips AppleDouble/metadata across darwin staging, afterPack (all darwin archs), and sets COPYFILE_DISABLE in build-pc-app.yml', async () => {
    const work = mkdtempSync(join(tmpdir(), 'imcodes-appledouble-defense-'));
    try {
      // 1. stagePcAppResources (darwin) strips ._* / .DS_Store / __MACOSX from daemon-runtime while keeping legitimate dotfiles.
      const fakeNodeExe = join(work, 'imcodes');
      writeFileSync(fakeNodeExe, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const tmuxDir = join(work, 'tmux');
      mkdirSync(join(tmuxDir, 'bin'), { recursive: true });
      mkdirSync(join(tmuxDir, 'licenses'), { recursive: true });
      writeFileSync(join(tmuxDir, 'bin', 'tmux'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      for (const term of ['screen', 'tmux-256color', 'xterm-256color']) {
        const sub = term.charCodeAt(0).toString(16).padStart(2, '0');
        mkdirSync(join(tmuxDir, 'terminfo', sub), { recursive: true });
        writeFileSync(join(tmuxDir, 'terminfo', sub, term), Buffer.from([0x1a, 0x01, 0x00, 0x00]));
      }
      for (const lic of ['libevent-BSD-3-Clause.txt', 'ncurses-MIT.txt', 'tmux-ISC.txt']) {
        writeFileSync(join(tmuxDir, 'licenses', lic), lic);
      }

      const runtimeDir = join(work, 'rt-darwin');
      mkdirSync(join(runtimeDir, 'bin'), { recursive: true });
      mkdirSync(join(runtimeDir, 'package', 'dist', 'src'), { recursive: true });
      writeFileSync(join(runtimeDir, 'package', 'package.json'), '{"name":"imcodes","version":"0.1.0"}\n');
      writeFileSync(join(runtimeDir, 'package', 'dist', 'src', 'index.js'), '// entry\n');
      writeFileSync(join(runtimeDir, 'bin', 'node'), '#!/bin/sh\necho node-arm64\n', { mode: 0o755 });
      writeFileSync(join(runtimeDir, 'bin', 'imcodes'), '#!/bin/sh\necho 0.1.0\n', { mode: 0o755 });
      writeFileSync(join(runtimeDir, '._stale'), 'appledouble');
      writeFileSync(join(runtimeDir, '.DS_Store'), 'dsstore');
      mkdirSync(join(runtimeDir, '__MACOSX'), { recursive: true });
      writeFileSync(join(runtimeDir, '__MACOSX', '._junk'), 'junk');
      mkdirSync(join(runtimeDir, 'package', 'node_modules', '.bin'), { recursive: true });
      writeFileSync(join(runtimeDir, 'package', 'node_modules', '.bin', 'tool'), 'tool');
      writeFileSync(join(runtimeDir, 'package', '.npmignore'), '');

      const stageDir = join(work, 'stage-darwin');
      stagePcAppResources({
        platform: 'darwin',
        nodeExePath: fakeNodeExe,
        tmuxDir,
        daemonRuntimeDir: runtimeDir,
        requireDaemonRuntime: true,
        stageDir,
        hostPlatform: 'darwin',
      });
      expect(existsSync(join(stageDir, 'daemon-runtime', '._stale'))).toBe(false);
      expect(existsSync(join(stageDir, 'daemon-runtime', '.DS_Store'))).toBe(false);
      expect(existsSync(join(stageDir, 'daemon-runtime', '__MACOSX'))).toBe(false);
      expect(existsSync(join(stageDir, 'daemon-runtime', 'package', 'node_modules', '.bin', 'tool'))).toBe(true);
      expect(existsSync(join(stageDir, 'daemon-runtime', 'package', '.npmignore'))).toBe(true);

      // 2. afterPack strips metadata on BOTH arm64 (arch 3) and universal (arch 4) darwin bundles.
      const { default: afterPack } = await import('../../apps/pc-app/scripts/after-pack.mjs');
      const prevStageEnv = process.env.IMCODES_PC_APP_MAC_STAGE_DIR;
      process.env.IMCODES_PC_APP_MAC_STAGE_DIR = stageDir;
      try {
        for (const arch of [3, 4]) {
          const outDir = join(work, `out-arch-${arch}`);
          const resDir = join(outDir, 'IM.codes.app', 'Contents', 'Resources');
          mkdirSync(join(resDir, 'licenses'), { recursive: true });
          mkdirSync(join(resDir, 'node_modules', '.bin'), { recursive: true });
          mkdirSync(join(resDir, '__MACOSX'), { recursive: true });
          writeFileSync(join(resDir, 'licenses', '._ncurses-MIT.txt'), 'appledouble');
          writeFileSync(join(resDir, '.DS_Store'), 'dsstore');
          writeFileSync(join(resDir, '__MACOSX', '._junk'), 'junk');
          writeFileSync(join(resDir, 'node_modules', '.bin', 'ok'), 'ok');
          writeFileSync(join(resDir, '.npmignore'), '');

          await afterPack({
            electronPlatformName: 'darwin',
            arch,
            appOutDir: outDir,
            packager: { appInfo: { productFilename: 'IM.codes' } },
          });

          expect(existsSync(join(resDir, 'licenses', '._ncurses-MIT.txt'))).toBe(false);
          expect(existsSync(join(resDir, '.DS_Store'))).toBe(false);
          expect(existsSync(join(resDir, '__MACOSX'))).toBe(false);
          expect(existsSync(join(resDir, 'node_modules', '.bin', 'ok'))).toBe(true);
          expect(existsSync(join(resDir, '.npmignore'))).toBe(true);
        }
      } finally {
        if (prevStageEnv === undefined) delete process.env.IMCODES_PC_APP_MAC_STAGE_DIR;
        else process.env.IMCODES_PC_APP_MAC_STAGE_DIR = prevStageEnv;
      }

      // 3. .github/workflows/build-pc-app.yml build-macos job sets COPYFILE_DISABLE: '1'.
      const wf = parseYaml(readFileSync('.github/workflows/build-pc-app.yml', 'utf8')) as {
        jobs: Record<string, { env?: Record<string, unknown> }>;
      };
      expect(wf.jobs['build-macos']?.env?.COPYFILE_DISABLE).toBe('1');
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
