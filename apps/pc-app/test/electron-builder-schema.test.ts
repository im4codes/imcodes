import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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
    expect(nsh).toContain('!ifdef BUILD_UNINSTALLER');
    expect(nsh).toContain('!macro customUnInstall');
    expect(nsh).toContain('${IfNot} ${isKeepShortcuts}');
    expect(nsh).toContain('GetUserDefaultUILanguage');
    expect(nsh).toContain('IntOp $2 $1 & 0x3FF');
    expect(nsh).toContain('IntOp $2 $LANGUAGE & 0x3FF');
    expect(nsh).toContain('"IM.codes 爱码"');
    expect(nsh).toContain('"${SHORTCUT_NAME}"');
    expect(nsh).toContain('${IfNot} ${isNoDesktopShortcut}');
    expect(nsh).toContain('pcAppReadShortcutTarget');
    expect(nsh).toContain('un.pcAppReadShortcutTarget');
    expect(nsh).toContain('pcAppCleanupOwnedShortcut');
    expect(nsh).toContain('pcAppTryMigrateShortcut');
    expect(nsh).toContain('IShellLinkW');
    expect(nsh).toContain('IPersistFile');
    expect(nsh).toContain('CreateShortCut');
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

  it('compiles installer.nsh with real Unicode makensis for both installer and BUILD_UNINSTALLER modes', () => {
    let makensisAvailable = false;
    try {
      execFileSync('which', ['makensis'], { stdio: 'pipe' });
      makensisAvailable = true;
    } catch {
      makensisAvailable = false;
    }
    if (!makensisAvailable) {
      return;
    }

    const workDir = mkdtempSync(join(tmpdir(), 'pc-app-nsis-compile-'));
    try {
      const rawNsh = readFileSync(PC_APP_WIN_INSTALLER_NSH);
      expect(rawNsh.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
      expect(rawNsh.subarray(3, 6)).not.toEqual(Buffer.from([0xef, 0xbb, 0xbf]));

      const nshNoBom = rawNsh.subarray(3).toString('utf8');
      const stubbedNsh = nshNoBom.replace(/WinShell::[A-Za-z0-9_]+[^\r\n]*/g, 'Nop');
      const stubIncludePath = join(workDir, 'installer-stub.nsh');
      writeFileSync(stubIncludePath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(stubbedNsh, 'utf8')]));

      const harness = (mode: 'install' | 'uninstall') => `
Unicode true
Name "IM.codes Test"
OutFile "${join(workDir, `test-${mode}.exe`)}"
RequestExecutionLevel user
!include "LogicLib.nsh"
!define SHORTCUT_NAME "IM.codes"
!define APP_EXECUTABLE_FILENAME "IM.codes.exe"
!define APP_ID "app.imcodes.pc"
!define APP_DESCRIPTION "IM.codes Desktop"
!define VERSION "0.1.0"
!define UNINSTALL_DISPLAY_NAME "IM.codes"
!define INSTALL_REGISTRY_KEY "Software\\\\IM.codes"
!define UNINSTALL_REGISTRY_KEY "Software\\\\Microsoft\\\\Windows\\\\CurrentVersion\\\\Uninstall\\\\IM.codes"
!define SHELL_CONTEXT HKCU
!define isNoDesktopShortcut '"" == "1"'
!define isKeepShortcuts '"" == "1"'
Var MENU_FILENAME
Var oldMenuDirectory
Var launchLink
Var appExe
Var newStartMenuLink
Var newDesktopLink
${mode === 'uninstall' ? '!define BUILD_UNINSTALLER' : ''}
!include "${stubIncludePath}"
Section "Main"
  StrCpy $MENU_FILENAME "IM.codes"
  StrCpy $oldMenuDirectory "IM.codes"
  StrCpy $launchLink "$SMPROGRAMS\\\\IM.codes.lnk"
  StrCpy $appExe "$INSTDIR\\\\IM.codes.exe"
  StrCpy $newStartMenuLink "$SMPROGRAMS\\\\IM.codes.lnk"
  StrCpy $newDesktopLink "$DESKTOP\\\\IM.codes.lnk"
  ${mode === 'install' ? '!insertmacro customInstall' : `WriteUninstaller "${join(workDir, 'uninst.exe')}"`}
SectionEnd
${
  mode === 'uninstall'
    ? `Section "Uninstall"
  StrCpy $MENU_FILENAME "IM.codes"
  StrCpy $oldMenuDirectory "IM.codes"
  !insertmacro customUnInstall
SectionEnd`
    : ''
}
`;

      for (const mode of ['install', 'uninstall'] as const) {
        const nsiPath = join(workDir, `${mode}.nsi`);
        writeFileSync(nsiPath, harness(mode), 'utf8');
        const output = execFileSync('makensis', ['-V3', nsiPath], { encoding: 'utf8' });
        expect(output).not.toMatch(/\bwarning\b/i);
      }
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('models bidirectional locale shortcut migration, failure rollback, --no-desktop-shortcut, and uninstall cleanup', () => {
    const nsh = readFileSync(PC_APP_WIN_INSTALLER_NSH, 'utf8');

    const desktopGuardIdx = nsh.indexOf('${IfNot} ${isNoDesktopShortcut}');
    const migrateCallIdx = nsh.indexOf('pcAppTryMigrateShortcut');
    const uninstCleanupIdx = nsh.indexOf('pcAppCleanupOwnedShortcut');
    expect(desktopGuardIdx).toBeGreaterThan(-1);
    expect(migrateCallIdx).toBeGreaterThan(-1);
    expect(uninstCleanupIdx).toBeGreaterThan(-1);
    expect(nsh.indexOf('${IfNot} ${isKeepShortcuts}')).toBeGreaterThan(nsh.indexOf('!macro customUnInstall'));

    type LnkEntry = { target: string; locked?: boolean; pinned?: boolean };
    type ShortcutState = {
      files: Map<string, LnkEntry>;
      shortcutNameReg: string;
      launchLink: string;
    };

    const APP_EXE = 'C:\\Users\\k\\AppData\\Local\\Programs\\imcodes\\IM.codes.exe';
    const OTHER_EXE = 'C:\\Other\\Vendor\\IM.codes.exe';
    const DEFAULT_NAME = 'IM.codes';
    const ZH_NAME = 'IM.codes 爱码';
    const deskPath = (name: string) => `DESKTOP\\${name}.lnk`;
    const smPath = (name: string, menu = '') => (menu ? `SM\\${menu}\\${name}.lnk` : `SM\\${name}.lnk`);

    const runInstall = (
      state: ShortcutState,
      opts: {
        primaryLangId: number;
        noDesktopShortcut?: boolean;
        failStartMenuCreate?: boolean;
        failDesktopCreate?: boolean;
      },
    ) => {
      state.files.set(smPath(DEFAULT_NAME), { target: APP_EXE, pinned: true });
      if (!opts.noDesktopShortcut) {
        state.files.set(deskPath(DEFAULT_NAME), { target: APP_EXE, pinned: true });
      }
      state.launchLink = smPath(DEFAULT_NAME);
      state.shortcutNameReg = DEFAULT_NAME;

      const targetName = opts.primaryLangId === 0x04 ? ZH_NAME : DEFAULT_NAME;
      const srcName = targetName === ZH_NAME ? DEFAULT_NAME : ZH_NAME;

      const tryMigrate = (src: string, dst: string, failCreate?: boolean): 'migrated' | 'reused' | 'missing' | 'failed' => {
        if (!state.files.has(src)) return 'missing';
        const existingDst = state.files.get(dst);
        if (existingDst) {
          if (!existingDst.locked) {
            state.files.delete(dst);
          } else if (existingDst.target.toLowerCase() === APP_EXE.toLowerCase()) {
            state.files.delete(src);
            return 'reused';
          } else {
            return 'failed';
          }
        }
        if (failCreate) {
          return 'failed';
        }
        const srcEntry = state.files.get(src)!;
        state.files.set(dst, { target: srcEntry.target, pinned: true });
        state.files.delete(src);
        return 'migrated';
      };

      const smResult = tryMigrate(smPath(srcName), smPath(targetName), opts.failStartMenuCreate);
      if (smResult === 'migrated' || smResult === 'reused') {
        state.launchLink = smPath(targetName);
      }

      let deskResult: 'migrated' | 'reused' | 'missing' | 'failed' = 'missing';
      if (!opts.noDesktopShortcut) {
        deskResult = tryMigrate(deskPath(srcName), deskPath(targetName), opts.failDesktopCreate);
      }

      const commitTargetName =
        smResult === 'migrated' || smResult === 'reused' || (smResult === 'missing' && (deskResult === 'migrated' || deskResult === 'reused'));
      if (commitTargetName) {
        state.shortcutNameReg = targetName;
      }
      return { smResult, deskResult };
    };

    const runUninstall = (state: ShortcutState, opts: { keepShortcuts?: boolean }) => {
      if (opts.keepShortcuts) return;
      for (const candidate of [
        deskPath(DEFAULT_NAME),
        deskPath(ZH_NAME),
        smPath(DEFAULT_NAME),
        smPath(ZH_NAME),
        smPath(DEFAULT_NAME, DEFAULT_NAME),
        smPath(ZH_NAME, DEFAULT_NAME),
      ]) {
        const entry = state.files.get(candidate);
        if (entry && entry.target.toLowerCase() === APP_EXE.toLowerCase()) {
          state.files.delete(candidate);
        }
      }
    };

    const state: ShortcutState = { files: new Map(), shortcutNameReg: DEFAULT_NAME, launchLink: '' };
    runInstall(state, { primaryLangId: 0x04 });
    expect(state.files.has(deskPath(ZH_NAME))).toBe(true);
    expect(state.files.has(smPath(ZH_NAME))).toBe(true);
    expect(state.files.has(deskPath(DEFAULT_NAME))).toBe(false);
    expect(state.shortcutNameReg).toBe(ZH_NAME);

    runInstall(state, { primaryLangId: 0x09 });
    expect(state.files.has(deskPath(DEFAULT_NAME))).toBe(true);
    expect(state.files.has(smPath(DEFAULT_NAME))).toBe(true);
    expect(state.files.has(deskPath(ZH_NAME))).toBe(false);
    expect(state.files.has(smPath(ZH_NAME))).toBe(false);
    expect(state.shortcutNameReg).toBe(DEFAULT_NAME);

    runUninstall(state, { keepShortcuts: true });
    state.files.delete(deskPath(DEFAULT_NAME));
    runInstall(state, { primaryLangId: 0x04, noDesktopShortcut: true });
    expect(state.files.has(deskPath(ZH_NAME))).toBe(false);
    expect(state.files.has(deskPath(DEFAULT_NAME))).toBe(false);
    expect(state.files.has(smPath(ZH_NAME))).toBe(true);

    state.files.set(deskPath(ZH_NAME), { target: OTHER_EXE });
    runUninstall(state, { keepShortcuts: false });
    expect(state.files.has(smPath(ZH_NAME))).toBe(false);
    expect(state.files.get(deskPath(ZH_NAME))?.target).toBe(OTHER_EXE);

    const failedState: ShortcutState = { files: new Map(), shortcutNameReg: DEFAULT_NAME, launchLink: '' };
    failedState.files.set(smPath(ZH_NAME), { target: OTHER_EXE, locked: true });
    const failRes = runInstall(failedState, { primaryLangId: 0x04, failDesktopCreate: true });
    expect(failRes.smResult).toBe('failed');
    expect(failRes.deskResult).toBe('failed');
    expect(failedState.files.has(smPath(DEFAULT_NAME))).toBe(true);
    expect(failedState.files.has(deskPath(DEFAULT_NAME))).toBe(true);
    expect(failedState.files.get(smPath(ZH_NAME))?.target).toBe(OTHER_EXE);
    expect(failedState.launchLink).toBe(smPath(DEFAULT_NAME));
    expect(failedState.shortcutNameReg).toBe(DEFAULT_NAME);

    const reuseState: ShortcutState = { files: new Map(), shortcutNameReg: DEFAULT_NAME, launchLink: '' };
    reuseState.files.set(smPath(ZH_NAME), { target: APP_EXE, locked: true });
    reuseState.files.set(deskPath(ZH_NAME), { target: APP_EXE, locked: true });
    const reuseRes = runInstall(reuseState, { primaryLangId: 0x04 });
    expect(reuseRes.smResult).toBe('reused');
    expect(reuseRes.deskResult).toBe('reused');
    expect(reuseState.files.has(smPath(DEFAULT_NAME))).toBe(false);
    expect(reuseState.files.has(deskPath(DEFAULT_NAME))).toBe(false);
    expect(reuseState.launchLink).toBe(smPath(ZH_NAME));
    expect(reuseState.shortcutNameReg).toBe(ZH_NAME);
  });
});
