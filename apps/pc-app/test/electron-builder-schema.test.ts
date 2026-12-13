import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
// @ts-expect-error ESM config module
import {
  createPcAppElectronBuilderConfig,
  PC_APP_BUNDLE_ID,
  PC_APP_MAC_LPROJ_DIR,
  PC_APP_PRODUCT_NAME,
  PC_APP_WIN_INSTALLER_NSH,
} from '../electron-builder.config.mjs';

const require = createRequire(import.meta.url);
const { Packager, CancellationToken } = require('app-builder-lib') as {
  Packager: new (
    options: { projectDir: string; config: Record<string, unknown> },
    cancellationToken: unknown,
  ) => { validateConfig(): Promise<void> };
  CancellationToken: new () => unknown;
};

describe('PC App electron-builder schema validation', () => {
  const pcAppDir = resolve(fileURLToPath(new URL('..', import.meta.url)));

  it('validates generated darwin and win32 configs against real app-builder-lib schema and rejects top-level zip', async () => {
    const releaseSha1 = 'A'.repeat(40);
    const winThumbprint = 'a'.repeat(40);
    const winSha256 = 'b'.repeat(64);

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
    expect(darwinCfg.protocols).toEqual([{ name: 'IM.codes', schemes: ['imcodes'] }]);
    expect(darwinCfg.productName).toBe('IM.codes');
    expect(darwinCfg.appId).toBe(PC_APP_BUNDLE_ID);
    expect(darwinCfg.mac.extendInfo.LSHasLocalizedDisplayName).toBe(true);
    expect(darwinCfg.mac.extendInfo.CFBundleLocalizations).toEqual(['en', 'zh-Hans', 'zh-Hant']);
    expect(darwinCfg.mac.extraResources).toContainEqual({ from: PC_APP_MAC_LPROJ_DIR, to: '.' });
    await new Packager({ projectDir: pcAppDir, config: darwinCfg }, new CancellationToken()).validateConfig();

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
    expect(winCfg.protocols).toEqual([{ name: 'IM.codes', schemes: ['imcodes'] }]);
    expect(winCfg.win.executableName).toBe(PC_APP_PRODUCT_NAME);
    expect(winCfg.nsis.include).toBe(PC_APP_WIN_INSTALLER_NSH);
    await new Packager({ projectDir: pcAppDir, config: winCfg }, new CancellationToken()).validateConfig();

    const invalidWithZip = createPcAppElectronBuilderConfig({
      platform: 'darwin',
      version: '0.1.0',
      env: {},
    });
    (invalidWithZip as Record<string, unknown>).zip = {
      artifactName: 'IM.codes-${version}-${arch}.${ext}',
    };
    await expect(
      new Packager({ projectDir: pcAppDir, config: invalidWithZip }, new CancellationToken()).validateConfig(),
    ).rejects.toThrow(/unknown property 'zip'/);
  });

  it('ships Unicode NSIS shortcut localization and macOS InfoPlist.strings for Chinese and non-Chinese locales', () => {
    const nshBuf = readFileSync(PC_APP_WIN_INSTALLER_NSH);
    expect(nshBuf.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    const nsh = nshBuf.toString('utf8');
    expect(nsh).toContain('!macro customInstall');
    expect(nsh).toContain('GetUserDefaultUILanguage');
    expect(nsh).toContain('IntOp $2 $1 & 0x3FF');
    expect(nsh).toContain('IntOp $2 $LANGUAGE & 0x3FF');
    expect(nsh).toContain('"IM.codes 爱码"');
    expect(nsh).toContain('"${SHORTCUT_NAME}"');
    expect(nsh).toContain('${IfNot} ${isNoDesktopShortcut}');
    expect(nsh).toContain('WinShell::UninstShortcut');
    expect(nsh).toContain('WinShell::SetLnkAUMI');
    expect(nsh).toContain('WriteRegStr SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" ShortcutName');
    expect(nsh).toContain('Shell32::SHChangeNotify');
    expect(nsh).not.toContain('aiDesk.to');

    const enStrings = readFileSync(resolve(PC_APP_MAC_LPROJ_DIR, 'en.lproj', 'InfoPlist.strings'), 'utf8');
    expect(enStrings).toContain('"CFBundleDisplayName" = "IM.codes";');
    expect(enStrings).toContain('"CFBundleName" = "IM.codes";');
    for (const zhLocale of ['zh-Hans.lproj', 'zh-Hant.lproj']) {
      const zhStrings = readFileSync(resolve(PC_APP_MAC_LPROJ_DIR, zhLocale, 'InfoPlist.strings'), 'utf8');
      expect(zhStrings).toContain('"CFBundleDisplayName" = "IM.codes 爱码";');
      expect(zhStrings).toContain('"CFBundleName" = "IM.codes 爱码";');
    }
  });
});
