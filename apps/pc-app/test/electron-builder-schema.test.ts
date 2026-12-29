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
const { parseDn } = require('builder-util-runtime') as {
  parseDn: (seq: string) => Map<string, string>;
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
    expect(winCfg.win.signtoolOptions.publisherName).toEqual([
      'CN=Lei Sun, O=Lei Sun, L=Kent, S=wa, C=US',
      'CN=Lei Sun, O=Lei Sun, L=Kent, S=WA, C=US',
    ]);
    expect(winCfg.nsis.include).toBe(PC_APP_WIN_INSTALLER_NSH);
    expect(winCfg.nsis.perMachine).toBe(true);
    await new Packager({ projectDir: pcAppDir, config: winCfg }, new CancellationToken()).validateConfig();

    const azureWinCfg = createPcAppElectronBuilderConfig({
      platform: 'win32',
      winArch: 'x64',
      version: '0.1.0',
      env: {
        IMCODES_PC_APP_REQUIRE_SIGNING: '1',
        IMCODES_WINDOWS_SIGNING_MODE: 'azure',
        IMCODES_AZURE_SIGNING_DLIB_PATH: 'C:\\tools\\Azure.CodeSigning.Dlib.dll',
        IMCODES_AZURE_SIGNING_METADATA_PATH: 'C:\\temp\\metadata.json',
        AZURE_CLIENT_ID: 'client-id',
        AZURE_TENANT_ID: 'tenant-id',
        AZURE_CLIENT_SECRET: 'client-secret',
        IMCODES_PC_APP_UPDATE_URL: 'https://dl.im.codes/pc-app',
      },
    });
    expect(azureWinCfg.win.signtoolOptions.publisherName).toEqual([
      'CN=Lei Sun, O=Lei Sun, L=Kent, S=wa, C=US',
      'CN=Lei Sun, O=Lei Sun, L=Kent, S=WA, C=US',
    ]);
    await new Packager({ projectDir: pcAppDir, config: azureWinCfg }, new CancellationToken()).validateConfig();

    // electron-updater's verifySignature compares parseDn(name) === parseDn(Subject) case-sensitively;
    // shipping both S=wa and S=WA guarantees full 5-RDN matching regardless of Windows casing.
    const matchesElectronUpdaterPublisher = (certSubject: string, publisherNames: string[]): boolean => {
      const subject = parseDn(certSubject);
      return publisherNames.some((name) => {
        const dn = parseDn(name);
        return dn.size > 0 && Array.from(dn.keys()).every((key) => dn.get(key) === subject.get(key));
      });
    };
    expect(matchesElectronUpdaterPublisher('CN=Lei Sun, O=Lei Sun, L=Kent, S=wa, C=US', azureWinCfg.win.signtoolOptions.publisherName)).toBe(true);
    expect(matchesElectronUpdaterPublisher('CN=Lei Sun, O=Lei Sun, L=Kent, S=WA, C=US', azureWinCfg.win.signtoolOptions.publisherName)).toBe(true);
    expect(matchesElectronUpdaterPublisher('CN=Evil, O=Evil, L=Kent, S=WA, C=US', azureWinCfg.win.signtoolOptions.publisherName)).toBe(false);

    const unsignedWinCfg = createPcAppElectronBuilderConfig({
      platform: 'win32',
      winArch: 'x64',
      version: '0.1.0',
      env: {},
    });
    expect(unsignedWinCfg.win.signtoolOptions.publisherName).toBeUndefined();
    expect(unsignedWinCfg.nsis.perMachine).toBe(true);
    await new Packager({ projectDir: pcAppDir, config: unsignedWinCfg }, new CancellationToken()).validateConfig();

    expect(() =>
      createPcAppElectronBuilderConfig({
        platform: 'win32',
        winArch: 'x64',
        env: {
          IMCODES_PC_APP_REQUIRE_SIGNING: '1',
          IMCODES_WINDOWS_SIGNING_MODE: 'azure',
          IMCODES_AZURE_SIGNING_DLIB_PATH: 'C:\\tools\\Azure.CodeSigning.Dlib.dll',
        },
      }),
    ).toThrow(/Azure Artifact Signing requires/);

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
    // Expandable "Show details" button override inside the single non-uninstaller customHeader.
    expect(nsh.match(/!macro customHeader\b/g)).toHaveLength(1);
    const headerStart = nsh.indexOf('!macro customHeader');
    const headerElse = nsh.indexOf('!else', headerStart);
    const headerEnd = nsh.indexOf('!macroend', headerStart);
    const headerInstallBranch = nsh.slice(headerStart, headerElse);
    const headerUninstBranch = nsh.slice(headerElse, headerEnd);
    expect(headerInstallBranch).toContain('ShowInstDetails hide');
    expect(headerUninstBranch).not.toContain('ShowInstDetails');
    const customInstallStart = nsh.indexOf('!macro customInstall');
    const customInstallEnd = nsh.indexOf('!macroend', customInstallStart);
    const customInstallBody = nsh.slice(customInstallStart, customInstallEnd);
    expect(customInstallBody).toContain('${IfNot} ${Silent}');
    expect(customInstallBody).toContain('SetDetailsPrint listonly');
    expect(customInstallBody).toContain('DetailPrint "Configuring Desktop and Start Menu shortcuts..."');
    expect(customInstallBody).toContain('DetailPrint "Shortcuts configured (Start Menu=$R4, Desktop=$R5)."');
    expect(customInstallBody).toContain('DetailPrint "Checking controlled-node installation..."');
    expect(customInstallBody).toContain('DetailPrint "Installing or verifying controlled-node service..."');
    expect(customInstallBody).toContain('DetailPrint "Installation steps completed."');
    expect(nsh).toContain('${IfNot} ${isKeepShortcuts}');
    expect(nsh).toContain('GetUserDefaultUILanguage');
    expect(nsh).toContain('IntOp $2 $1 & 0x3FF');
    expect(nsh).toContain('IntOp $2 $LANGUAGE & 0x3FF');
    expect(nsh).toContain('"IM.codes 爱码"');
    expect(nsh).toContain('"${SHORTCUT_NAME}"');
    expect(nsh).toContain('${IfNot} ${isNoDesktopShortcut}');
    expect(nsh).toContain('pcAppReadShortcutTarget');
    expect(nsh).toContain('_pcAppDefReadShortcutTarget "un."');
    expect(nsh).toContain('pcAppCheckOwnedShortcut');
    expect(nsh).toContain('un.pcAppCheckOwnedShortcut');
    expect(nsh).toContain('pcAppCleanupOwnedShortcut');
    expect(nsh).toContain('pcAppTryMigrateShortcut');
    expect(nsh).toContain('IShellLinkW');
    expect(nsh).toContain('IPersistFile');
    expect(nsh).toContain('CreateShortCut');
    expect(nsh).toContain('WinShell::UninstShortcut');
    expect(nsh).toContain('WinShell::SetLnkAUMI');
    expect(nsh).toContain('WriteRegStr SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" ShortcutName');
    expect(nsh).toContain('Shell32::SHChangeNotify');
    expect(nsh).toContain('ReadEnvStr $2 "ProgramData"');
    expect(nsh).toContain('SetRegView 64');
    expect(nsh).toContain('SetRegView lastused');
    expect(nsh).toContain('ReadRegStr $4 HKLM "Software\\IM.codes\\ControlledNode" "EdgeInstallPending"');
    expect(nsh).toContain('WriteRegStr HKLM "Software\\IM.codes\\ControlledNode" "EdgeInstallPending" "1"');
    expect(nsh).toContain('DeleteRegValue HKLM "Software\\IM.codes\\ControlledNode" "EdgeInstallPending"');
    expect(nsh).toContain('Failed to persist controlled-node pending marker in HKLM');
    expect(nsh).not.toContain('edge-install.pending');
    expect(nsh).toContain('$2\\IM.codes\\node\\credential.json');
    expect(nsh).toContain('$2\\imcodes-node\\credential.json');
    expect(nsh).toContain('$INSTDIR\\resources\\controlled-node\\imcodes-edge.exe');
    expect(nsh).toContain('$INSTDIR\\resources\\controlled-node\\locale-servers.ini');
    expect(nsh).toContain('$INSTDIR\\resources\\controlled-node\\install-edge.ps1');
    expect(nsh).toContain('ReadINIStr');
    expect(nsh).toContain('WindowsPowerShell\\v1.0\\powershell.exe');
    expect(nsh).toContain('nsExec::ExecToLog /TIMEOUT=45000');
    expect(nsh).toContain('-TimeoutMs 30000');
    expect(nsh).toContain('$2 == "124"');
    expect(nsh).toContain('ClearErrors');
    expect(nsh).toContain('!macro customCheckAppRunning');
    expect(nsh).not.toContain('!insertmacro _CHECK_APP_RUNNING');
    expect(nsh).not.toContain("StartsWith('$INSTDIR'");
    expect(nsh).toContain('IMCODES_NSIS_APP_EXE');
    expect(nsh).toContain('IMCODES_NSIS_INSTDIR');
    expect(nsh).toContain('IMCODES_NSIS_PROFILE');
    expect(nsh).toContain('IMCODES_NSIS_LOCK_TOKEN');
    expect(nsh).toContain('daemon-runtime-upgrade.lock.d');
    expect(nsh).toContain('[IO.FileMode]::CreateNew');
    expect(nsh).toContain('LOCK_BUSY=1');
    expect(nsh).toContain('RESTART_ELIGIBLE=1');
    expect(nsh).toContain('Function .onInstFailed');
    expect(nsh).toContain('Function .onGUIEnd');
    expect(nsh).toContain('Call pcAppReleaseOwnedUpgradeLock');
    expect(nsh).toContain('SetErrorLevel 2');
    expect(nsh).toContain('pc-app-uninst-close-exact.ps1');
    expect(nsh).toContain('StartsWith($$rtPrefix');
    expect(nsh).toContain('Equals($$seaExe');
    expect(nsh).toContain('nsExec::ExecToStack /TIMEOUT=10000');
    expect(nsh).toContain('nsExec::ExecToLog /TIMEOUT=5000');
    expect(nsh).toContain('schtasks.exe');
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

      const nsisIncludeDir = join(pcAppDir, 'node_modules', 'app-builder-lib', 'templates', 'nsis', 'include');
      const harness = (mode: 'install' | 'install-menu' | 'uninstall') => `
Unicode true
Name "IM.codes Test"
OutFile "${join(workDir, `test-${mode}.exe`)}"
RequestExecutionLevel user
!addincludedir "${nsisIncludeDir}"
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
!define isUpdated '"" == "1"'
!define isForceRun '"" == "1"'
!macro quitSuccess
  SetErrorLevel 0
  Quit
!macroend
!macro IS_POWERSHELL_AVAILABLE
!macroend
!macro _CHECK_APP_RUNNING
!macroend
!macro _pcAppStubExecShell OUT TARGET VERB ARGS
  StrCpy \${OUT} ""
!macroend
!define StdUtils.ExecShellAsUser '!insertmacro _pcAppStubExecShell'
${mode !== 'uninstall' ? '!include "MUI2.nsh"\nShowInstDetails nevershow' : ''}
${mode === 'install-menu' ? '!define MENU_FILENAME "IM.codes"' : ''}
${mode === 'uninstall' ? '!define BUILD_UNINSTALLER' : ''}
; Include installer.nsh in exact electron-builder sharedHeader order (before LogicLib.nsh and link/install Vars).
!include "${stubIncludePath}"
Var newStartMenuLink
Var oldStartMenuLink
Var newDesktopLink
Var oldDesktopLink
Var oldMenuDirectory
!include "LogicLib.nsh"
!ifndef BUILD_UNINSTALLER
  Var appExe
  Var launchLink
  !insertmacro MUI_PAGE_INSTFILES
  !insertmacro customFinishPage
  !insertmacro MUI_LANGUAGE "English"
!endif
!ifmacrodef customHeader
  !insertmacro customHeader
!endif
Section "Main"
  !ifndef BUILD_UNINSTALLER
    StrCpy $oldDesktopLink "$DESKTOP\\\\IM.codes.lnk"
    StrCpy $oldStartMenuLink "$SMPROGRAMS\\\\IM.codes.lnk"
    StrCpy $oldMenuDirectory "IM.codes"
    StrCpy $launchLink "$SMPROGRAMS\\\\IM.codes.lnk"
    StrCpy $appExe "$INSTDIR\\\\IM.codes.exe"
    StrCpy $newStartMenuLink "$SMPROGRAMS\\\\IM.codes.lnk"
    StrCpy $newDesktopLink "$DESKTOP\\\\IM.codes.lnk"
    !insertmacro customCheckAppRunning
    !insertmacro customInstall
  !else
    WriteUninstaller "${join(workDir, 'uninst.exe')}"
  !endif
SectionEnd
${
  mode === 'uninstall'
    ? `Section "Uninstall"
  StrCpy $newStartMenuLink "$SMPROGRAMS\\\\IM.codes.lnk"
  StrCpy $newDesktopLink "$DESKTOP\\\\IM.codes.lnk"
  StrCpy $oldDesktopLink "$DESKTOP\\\\IM.codes.lnk"
  StrCpy $oldStartMenuLink "$SMPROGRAMS\\\\IM.codes.lnk"
  StrCpy $oldMenuDirectory "IM.codes"
  !insertmacro customCheckAppRunning
  !insertmacro customUnInstall
SectionEnd`
    : ''
}
`;

      for (const mode of ['install', 'install-menu', 'uninstall'] as const) {
        const nsiPath = join(workDir, `${mode}.nsi`);
        writeFileSync(nsiPath, harness(mode), 'utf8');
        const output = execFileSync('makensis', ['-WX', '-INPUTCHARSET', 'UTF8', '-V3', nsiPath], { encoding: 'utf8' });
        expect(output).not.toMatch(/\bwarning\b/i);
      }
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('models bidirectional KeepShortcuts upgrades, deferred migration after --no-desktop-shortcut, Start Menu divergence, and failure rollback', () => {
    const nsh = readFileSync(PC_APP_WIN_INSTALLER_NSH, 'utf8');

    const customHeaderIdx = nsh.indexOf('!macro customHeader');
    const desktopGuardIdx = nsh.indexOf('${IfNot} ${isNoDesktopShortcut}');
    const migrateCallIdx = nsh.indexOf('pcAppTryMigrateShortcut');
    const uninstCleanupIdx = nsh.indexOf('pcAppCleanupOwnedShortcut');
    const fallbackStartIdx = nsh.indexOf('Call pcAppCheckOwnedShortcut');
    expect(customHeaderIdx).toBeGreaterThan(-1);
    expect(desktopGuardIdx).toBeGreaterThan(-1);
    expect(migrateCallIdx).toBeGreaterThan(-1);
    expect(uninstCleanupIdx).toBeGreaterThan(-1);
    expect(fallbackStartIdx).toBeGreaterThan(-1);
    expect(nsh.indexOf('${IfNot} ${isKeepShortcuts}')).toBeGreaterThan(nsh.indexOf('!macro customUnInstall'));
    expect(nsh).toContain('StrCpy $oldDesktopLink ""');
    expect(nsh).toContain('StrCpy $oldStartMenuLink ""');
    expect(nsh).toContain('!macro customFinishPage');
    expect(nsh).toContain('Function pcAppFinishPagePre');
    expect(nsh).toContain('${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"');
    expect(nsh).toContain('!insertmacro MUI_PAGE_FINISH');

    type LnkEntry = { target: string; locked?: boolean; pinned?: boolean };
    type ShortcutState = {
      files: Map<string, LnkEntry>;
      appInstalled: boolean;
      keepShortcutsReg: boolean;
      shortcutNameReg: string;
      menuDirectoryReg: string;
      launchLink: string;
    };

    const APP_EXE = 'C:\\Users\\k\\AppData\\Local\\Programs\\imcodes\\IM.codes.exe';
    const OTHER_EXE = 'C:\\Other\\Vendor\\IM.codes.exe';
    const DEFAULT_NAME = 'IM.codes';
    const ZH_NAME = 'IM.codes 爱码';
    const deskPath = (name: string) => `DESKTOP\\${name}.lnk`;
    const smPath = (name: string, menu = '') => (menu ? `SM\\${menu}\\${name}.lnk` : `SM\\${name}.lnk`);
    const isOwned = (state: ShortcutState, path: string): boolean => {
      const entry = state.files.get(path);
      return !!entry && entry.target.toLowerCase() === APP_EXE.toLowerCase();
    };

    // Mirrors upstream installSection.nsh + common.nsh + include/installer.nsh followed by customInstall.
    const runInstall = (
      state: ShortcutState,
      opts: {
        primaryLangId: number;
        updated?: boolean;
        noDesktopShortcut?: boolean;
        menuFilename?: string;
        failStartMenuCreate?: boolean;
        failDesktopCreate?: boolean;
      },
    ) => {
      const menuFilename = opts.menuFilename ?? '';
      // 1. Upstream setLinkVars + keepShortcuts check
      const oldShortcutName = state.shortcutNameReg || DEFAULT_NAME;
      const oldDesktopLink = deskPath(oldShortcutName);
      const newDesktopLink = deskPath(DEFAULT_NAME);
      const oldMenuDirectory = state.menuDirectoryReg;
      const oldStartMenuLink = smPath(oldShortcutName, oldMenuDirectory);
      const newStartMenuLink = smPath(DEFAULT_NAME, menuFilename);
      const keepShortcuts = !!opts.updated && state.keepShortcutsReg && state.appInstalled;

      // 2. Upstream installApplicationFiles + registryAddInstallInfo + addStartMenuLink + addDesktopLink
      state.appInstalled = true;
      state.shortcutNameReg = DEFAULT_NAME;
      state.keepShortcutsReg = true;
      state.menuDirectoryReg = menuFilename;

      if (!keepShortcuts) {
        state.files.set(newStartMenuLink, { target: APP_EXE, pinned: true });
      } else if (oldStartMenuLink !== newStartMenuLink && state.files.has(oldStartMenuLink)) {
        const entry = state.files.get(oldStartMenuLink)!;
        if (!state.files.get(newStartMenuLink)?.locked) {
          state.files.set(newStartMenuLink, { target: entry.target, pinned: true });
          state.files.delete(oldStartMenuLink);
        }
      }

      if (!opts.noDesktopShortcut) {
        if (!keepShortcuts) {
          state.files.set(newDesktopLink, { target: APP_EXE, pinned: true });
        } else if (oldDesktopLink !== newDesktopLink && state.files.has(oldDesktopLink)) {
          const entry = state.files.get(oldDesktopLink)!;
          if (!state.files.get(newDesktopLink)?.locked) {
            state.files.set(newDesktopLink, { target: entry.target, pinned: true });
            state.files.delete(oldDesktopLink);
          }
        }
      }

      state.launchLink = state.files.has(newStartMenuLink) ? newStartMenuLink : APP_EXE;

      // 3. Mirror customInstall in apps/pc-app/build/installer.nsh
      const isZh = opts.primaryLangId === 0x04;
      const targetName = isZh ? ZH_NAME : DEFAULT_NAME;
      const smDst = smPath(targetName, menuFilename);
      const deskDst = deskPath(targetName);

      const tryMigrate = (src: string, dst: string, failCreate?: boolean): 'migrated' | 'reused' | 'existing' | 'absent' | 'failed' => {
        if (src === dst) {
          return isOwned(state, dst) ? 'existing' : 'absent';
        }
        if (isOwned(state, src)) {
          const existingDst = state.files.get(dst);
          if (existingDst) {
            if (existingDst.target.toLowerCase() !== APP_EXE.toLowerCase()) {
              return 'failed';
            }
            if (!existingDst.locked) {
              state.files.delete(dst);
            } else {
              state.files.delete(src);
              return 'reused';
            }
          }
          if (failCreate) {
            return 'failed';
          }
          const srcEntry = state.files.get(src)!;
          state.files.set(dst, { target: srcEntry.target, pinned: true });
          state.files.delete(src);
          return 'migrated';
        }
        return isOwned(state, dst) ? 'existing' : 'absent';
      };

      const cleanupOwned = (candidate: string) => {
        if (isOwned(state, candidate)) {
          state.files.delete(candidate);
        }
      };

      // Start Menu migration + fallback recovery for ShortcutName / MenuDirectory divergence
      let smResult = tryMigrate(newStartMenuLink, smDst, opts.failStartMenuCreate);
      if (smResult === 'absent') {
        if (!isZh) {
          const altSm = smPath(ZH_NAME, menuFilename);
          if (isOwned(state, altSm)) {
            smResult = tryMigrate(altSm, smDst, opts.failStartMenuCreate);
          }
        }
        if (smResult === 'absent' && oldMenuDirectory !== '') {
          const oldAlt = isOwned(state, smPath(ZH_NAME, oldMenuDirectory))
            ? smPath(ZH_NAME, oldMenuDirectory)
            : isOwned(state, smPath(DEFAULT_NAME, oldMenuDirectory))
              ? smPath(DEFAULT_NAME, oldMenuDirectory)
              : '';
          if (oldAlt) {
            smResult = tryMigrate(oldAlt, smDst, opts.failStartMenuCreate);
          }
        }
      }

      if (smResult === 'migrated' || smResult === 'reused' || smResult === 'existing') {
        if (state.launchLink === APP_EXE || state.launchLink === newStartMenuLink) {
          state.launchLink = smDst;
        }
        if (!isZh) {
          const altSm = smPath(ZH_NAME, menuFilename);
          if (altSm !== smDst) cleanupOwned(altSm);
        }
        if (oldMenuDirectory !== '') {
          const oldZh = smPath(ZH_NAME, oldMenuDirectory);
          const oldEn = smPath(DEFAULT_NAME, oldMenuDirectory);
          if (oldZh !== smDst) cleanupOwned(oldZh);
          if (oldEn !== smDst) cleanupOwned(oldEn);
        }
      }

      // Desktop migration + deferred migration recovery after --no-desktop-shortcut
      let deskResult: 'migrated' | 'reused' | 'existing' | 'absent' | 'failed' = 'absent';
      if (!opts.noDesktopShortcut) {
        deskResult = tryMigrate(newDesktopLink, deskDst, opts.failDesktopCreate);
        if (deskResult === 'absent' && !isZh) {
          const altDesk = deskPath(ZH_NAME);
          if (isOwned(state, altDesk)) {
            deskResult = tryMigrate(altDesk, deskDst, opts.failDesktopCreate);
          }
        }
        if (!isZh && deskResult !== 'failed' && deskResult !== 'absent') {
          const altDesk = deskPath(ZH_NAME);
          if (altDesk !== deskDst) cleanupOwned(altDesk);
        }
      }

      if (isZh) {
        if (smResult === 'migrated' || smResult === 'reused' || smResult === 'existing') {
          state.shortcutNameReg = targetName;
        } else if (smResult === 'absent' && (deskResult === 'migrated' || deskResult === 'reused' || deskResult === 'existing')) {
          state.shortcutNameReg = targetName;
        } else {
          state.shortcutNameReg = DEFAULT_NAME;
        }
      } else {
        if (smResult === 'migrated' || smResult === 'reused' || smResult === 'existing') {
          state.shortcutNameReg = DEFAULT_NAME;
        } else if (smResult === 'failed' || deskResult === 'failed') {
          state.shortcutNameReg = ZH_NAME;
        } else {
          state.shortcutNameReg = DEFAULT_NAME;
        }
      }

      // End-of-customInstall launchLink ownership guard: never hand off an unowned shortcut to upstream launch.
      if (state.launchLink !== APP_EXE && !isOwned(state, state.launchLink)) {
        state.launchLink = APP_EXE;
      }

      return { smResult, deskResult };
    };

    const runUninstall = (state: ShortcutState, opts: { keepShortcuts?: boolean }) => {
      // Upstream setLinkVars
      const oldShortcutName = state.shortcutNameReg || DEFAULT_NAME;
      let oldDesktopLink = deskPath(oldShortcutName);
      let oldStartMenuLink = smPath(oldShortcutName, state.menuDirectoryReg);

      // customUnInstall
      if (!opts.keepShortcuts) {
        for (const candidate of [
          deskPath(DEFAULT_NAME),
          deskPath(ZH_NAME),
          smPath(DEFAULT_NAME),
          smPath(ZH_NAME),
          smPath(DEFAULT_NAME, DEFAULT_NAME),
          smPath(ZH_NAME, DEFAULT_NAME),
          ...(state.menuDirectoryReg ? [smPath(DEFAULT_NAME, state.menuDirectoryReg), smPath(ZH_NAME, state.menuDirectoryReg)] : []),
          oldDesktopLink,
          oldStartMenuLink,
        ]) {
          if (candidate && isOwned(state, candidate)) {
            state.files.delete(candidate);
          }
        }
        // Clear oldDesktopLink / oldStartMenuLink before upstream uninstaller.nsh:194-201 runs Delete.
        oldDesktopLink = '';
        oldStartMenuLink = '';
      }

      // Upstream uninstaller.nsh:187 deletes $INSTDIR, then lines 190-206 run Delete on $oldDesktopLink / $oldStartMenuLink.
      if (!opts.keepShortcuts) {
        state.appInstalled = false;
        if (oldDesktopLink) {
          state.files.delete(oldDesktopLink);
        }
        if (oldStartMenuLink) {
          state.files.delete(oldStartMenuLink);
        }
      }
    };

    // 1. P0 regression counterexample:
    //    zh-CN install -> en-US --updated --no-desktop-shortcut -> normal en-US --updated (KeepShortcuts=true) -> final uninstall.
    const state: ShortcutState = {
      files: new Map(),
      appInstalled: false,
      keepShortcutsReg: false,
      shortcutNameReg: DEFAULT_NAME,
      menuDirectoryReg: '',
      launchLink: '',
    };
    runInstall(state, { primaryLangId: 0x04 });
    expect(state.files.has(deskPath(ZH_NAME))).toBe(true);
    expect(state.files.has(smPath(ZH_NAME))).toBe(true);
    expect(state.shortcutNameReg).toBe(ZH_NAME);

    // Step 2: en-US update with --no-desktop-shortcut (KeepShortcuts=true) switches Start Menu + ShortcutName, leaves Desktop ZH link.
    runUninstall(state, { keepShortcuts: true });
    state.appInstalled = true; // KeepShortcuts keeps $appExe on disk during update
    runInstall(state, { primaryLangId: 0x09, updated: true, noDesktopShortcut: true });
    expect(state.files.has(smPath(DEFAULT_NAME))).toBe(true);
    expect(state.files.has(smPath(ZH_NAME))).toBe(false);
    expect(state.files.has(deskPath(ZH_NAME))).toBe(true);
    expect(state.files.has(deskPath(DEFAULT_NAME))).toBe(false);
    expect(state.shortcutNameReg).toBe(DEFAULT_NAME);

    // Step 3: normal en-US --updated (KeepShortcuts=true, Desktop shortcuts allowed) MUST recover & migrate Desktop ZH -> EN!
    const step3 = runInstall(state, { primaryLangId: 0x09, updated: true });
    expect(step3.deskResult).toBe('migrated');
    expect(state.files.has(deskPath(DEFAULT_NAME))).toBe(true);
    expect(state.files.has(deskPath(ZH_NAME))).toBe(false);
    expect(state.files.has(smPath(DEFAULT_NAME))).toBe(true);
    expect(state.launchLink).toBe(smPath(DEFAULT_NAME));

    // 2. Same persistent-name divergence on Start Menu (ShortcutName already "IM.codes" while Start Menu still holds "IM.codes 爱码.lnk"):
    const smDiverged: ShortcutState = {
      files: new Map([[smPath(ZH_NAME), { target: APP_EXE, pinned: true }]]),
      appInstalled: true,
      keepShortcutsReg: true,
      shortcutNameReg: DEFAULT_NAME,
      menuDirectoryReg: '',
      launchLink: '',
    };
    const smRec = runInstall(smDiverged, { primaryLangId: 0x09, updated: true, noDesktopShortcut: true });
    expect(smRec.smResult).toBe('migrated');
    expect(smDiverged.files.has(smPath(DEFAULT_NAME))).toBe(true);
    expect(smDiverged.files.has(smPath(ZH_NAME))).toBe(false);
    expect(smDiverged.launchLink).toBe(smPath(DEFAULT_NAME));

    // 3. Respects user deletion of both Desktop links on KeepShortcuts=true update (never recreates).
    state.files.delete(deskPath(DEFAULT_NAME));
    const afterDelete = runInstall(state, { primaryLangId: 0x09, updated: true });
    expect(afterDelete.deskResult).toBe('absent');
    expect(state.files.has(deskPath(DEFAULT_NAME))).toBe(false);
    expect(state.files.has(deskPath(ZH_NAME))).toBe(false);

    // 4. Never hijacks or deletes unrelated app's Desktop link with matching localized name.
    state.files.set(deskPath(ZH_NAME), { target: OTHER_EXE });
    const unrelatedRes = runInstall(state, { primaryLangId: 0x09, updated: true });
    expect(unrelatedRes.deskResult).toBe('absent');
    expect(state.files.get(deskPath(ZH_NAME))?.target).toBe(OTHER_EXE);
    expect(state.files.has(deskPath(DEFAULT_NAME))).toBe(false);
    runUninstall(state, { keepShortcuts: false });
    expect(state.files.has(smPath(DEFAULT_NAME))).toBe(false);
    expect(state.files.get(deskPath(ZH_NAME))?.target).toBe(OTHER_EXE);

    // 5. Failed migration rollback (zh-CN and en-US) preserves SRC, $launchLink, and ShortcutName.
    const failedZh: ShortcutState = {
      files: new Map([[smPath(ZH_NAME), { target: OTHER_EXE, locked: true }]]),
      appInstalled: false,
      keepShortcutsReg: false,
      shortcutNameReg: DEFAULT_NAME,
      menuDirectoryReg: '',
      launchLink: '',
    };
    const failZhRes = runInstall(failedZh, { primaryLangId: 0x04, failDesktopCreate: true });
    expect(failZhRes.smResult).toBe('failed');
    expect(failZhRes.deskResult).toBe('failed');
    expect(failedZh.files.has(smPath(DEFAULT_NAME))).toBe(true);
    expect(failedZh.files.has(deskPath(DEFAULT_NAME))).toBe(true);
    expect(failedZh.launchLink).toBe(smPath(DEFAULT_NAME));
    expect(failedZh.shortcutNameReg).toBe(DEFAULT_NAME);

    const failedEn: ShortcutState = {
      files: new Map([
        [smPath(ZH_NAME), { target: APP_EXE, pinned: true }],
        [smPath(DEFAULT_NAME), { target: OTHER_EXE, locked: true }],
      ]),
      appInstalled: true,
      keepShortcutsReg: true,
      shortcutNameReg: DEFAULT_NAME,
      menuDirectoryReg: '',
      launchLink: '',
    };
    const failEnRes = runInstall(failedEn, { primaryLangId: 0x09, updated: true, noDesktopShortcut: true });
    expect(failEnRes.smResult).toBe('failed');
    expect(failedEn.files.has(smPath(ZH_NAME))).toBe(true);
    expect(failedEn.shortcutNameReg).toBe(ZH_NAME);
    expect(failedEn.launchLink).toBe(APP_EXE);

    // 5b. Chinese install with --no-desktop-shortcut while Desktop has an unrelated OTHER_EXE shortcut
    //     named "IM.codes 爱码.lnk": Start Menu switches ShortcutName to "IM.codes 爱码", and final
    //     uninstall (customUnInstall + upstream Delete $oldDesktopLink/$oldStartMenuLink) must spare OTHER_EXE.
    const noDeskWithForeign: ShortcutState = {
      files: new Map([[deskPath(ZH_NAME), { target: OTHER_EXE }]]),
      appInstalled: false,
      keepShortcutsReg: false,
      shortcutNameReg: DEFAULT_NAME,
      menuDirectoryReg: '',
      launchLink: '',
    };
    runInstall(noDeskWithForeign, { primaryLangId: 0x04, noDesktopShortcut: true });
    expect(noDeskWithForeign.shortcutNameReg).toBe(ZH_NAME);
    expect(noDeskWithForeign.files.has(smPath(ZH_NAME))).toBe(true);
    expect(noDeskWithForeign.files.get(deskPath(ZH_NAME))?.target).toBe(OTHER_EXE);
    runUninstall(noDeskWithForeign, { keepShortcuts: false });
    expect(noDeskWithForeign.files.has(smPath(ZH_NAME))).toBe(false);
    expect(noDeskWithForeign.files.get(deskPath(ZH_NAME))?.target).toBe(OTHER_EXE);

    // 6. Locked pre-existing owned target reuses DST cleanly and removes old link.
    const reuseState: ShortcutState = {
      files: new Map([
        [smPath(ZH_NAME), { target: APP_EXE, locked: true }],
        [deskPath(ZH_NAME), { target: APP_EXE, locked: true }],
      ]),
      appInstalled: false,
      keepShortcutsReg: false,
      shortcutNameReg: DEFAULT_NAME,
      menuDirectoryReg: '',
      launchLink: '',
    };
    const reuseRes = runInstall(reuseState, { primaryLangId: 0x04 });
    expect(reuseRes.smResult).toBe('reused');
    expect(reuseRes.deskResult).toBe('reused');
    expect(reuseState.files.has(smPath(DEFAULT_NAME))).toBe(false);
    expect(reuseState.files.has(deskPath(DEFAULT_NAME))).toBe(false);
    expect(reuseState.launchLink).toBe(smPath(ZH_NAME));
    expect(reuseState.shortcutNameReg).toBe(ZH_NAME);
  });
});
