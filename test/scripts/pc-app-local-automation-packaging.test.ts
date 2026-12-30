import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// @ts-expect-error ESM script module
import { createPcAppElectronBuilderConfig, PC_APP_MAC_LOCAL_AUTOMATION_BINARY } from '../../apps/pc-app/electron-builder.config.mjs';
// @ts-expect-error ESM script module
import {
  ensureWindowsStagedFileSigned,
  parseBuildPcAppArgs,
  stagePcAppResources,
  verifyPackagedMacosApp,
  verifyPackagedWindowsDir,
} from '../../scripts/build-pc-app.mjs';
// @ts-expect-error ESM script module
import {
  BUNDLED_TMUX_REQUIRED_TERMS,
  BUNDLED_TMUX_SOURCES,
} from '../../scripts/build-macos-bundled-tmux.mjs';
// @ts-expect-error ESM script module
import {
  collectPcAppShellFiles,
  computePcAppShellHash,
  PC_APP_SHELL_DIRS,
  PC_APP_SHELL_FILES,
} from '../../scripts/pc-app-shell-hash.mjs';

const REPO_ROOT = resolve(__dirname, '..', '..');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeExec(filePath: string, content = '#!/bin/sh\nexit 0\n'): void {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
  chmodSync(filePath, 0o755);
}

function populateFakeTmuxLayout(baseDir: string): void {
  writeExec(join(baseDir, 'bin', 'tmux'));
  for (const term of BUNDLED_TMUX_REQUIRED_TERMS) {
    const dir = join(baseDir, 'terminfo', term[0]!);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, term), 'ti', 'utf8');
  }
  mkdirSync(join(baseDir, 'licenses'), { recursive: true });
  for (const pkg of Object.values(BUNDLED_TMUX_SOURCES) as Array<{ licenseOutFilename: string }>) {
    writeFileSync(join(baseDir, 'licenses', pkg.licenseOutFilename), 'LICENSE', 'utf8');
  }
}

function makeFakeTmuxDir(root: string): string {
  const tmuxDir = join(root, 'tmux');
  populateFakeTmuxLayout(tmuxDir);
  return tmuxDir;
}

function makeFakeMacApp(root: string, { withLocalAutomation = false, localAutomationContent = '#!/bin/sh\n' } = {}): string {
  const appPath = join(root, 'IM.codes.app');
  const res = join(appPath, 'Contents', 'Resources');
  writeExec(join(res, 'imcodes'));
  writeExec(join(res, 'imcodes-speech'));
  populateFakeTmuxLayout(res);
  if (withLocalAutomation) {
    writeExec(join(res, 'imcodes-local-automation'), localAutomationContent);
  }
  return appPath;
}

function makeFakeWinDir(root: string, { withLocalAutomation = false, localAutomationContent = 'MZfake' } = {}): string {
  const winDir = join(root, 'win-unpacked');
  const res = join(winDir, 'resources');
  mkdirSync(res, { recursive: true });
  writeFileSync(join(winDir, 'IM.codes.exe'), 'MZshell', 'utf8');
  writeFileSync(join(res, 'imcodes.exe'), 'MZdaemon', 'utf8');
  if (withLocalAutomation) {
    writeFileSync(join(res, 'imcodes-local-automation.exe'), localAutomationContent, 'utf8');
  }
  return winDir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('PC App local-automation packaging & Bluetooth permission contracts', () => {
  it('declares NSBluetoothAlwaysUsageDescription in electron-builder mac.extendInfo and all lproj InfoPlist.strings', () => {
    const config = createPcAppElectronBuilderConfig({
      platform: 'darwin',
      macArch: 'universal',
      includeLocalAutomation: true,
    });
    const btDesc = config.mac?.extendInfo?.NSBluetoothAlwaysUsageDescription;
    expect(typeof btDesc).toBe('string');
    expect(btDesc.toLowerCase()).toContain('bluetooth');
    expect(config.mac?.binaries).toContain(PC_APP_MAC_LOCAL_AUTOMATION_BINARY);

    for (const locale of ['en.lproj', 'zh-Hans.lproj', 'zh-Hant.lproj']) {
      const plistStrings = readFileSync(
        join(REPO_ROOT, 'apps', 'pc-app', 'build', 'lproj', locale, 'InfoPlist.strings'),
        'utf8',
      );
      expect(plistStrings, `${locale} missing NSBluetoothAlwaysUsageDescription`).toMatch(
        /"NSBluetoothAlwaysUsageDescription"\s*=\s*"[^"]+";/,
      );
    }
  });

  it('parses --require-local-automation flag and defaults to false', () => {
    expect(parseBuildPcAppArgs(['--platform', 'darwin']).requireLocalAutomation).toBe(false);
    expect(parseBuildPcAppArgs(['--platform', 'darwin', '--require-local-automation']).requireLocalAutomation).toBe(true);
    expect(parseBuildPcAppArgs(['--platform', 'win32', '--require-local-automation']).requireLocalAutomation).toBe(true);
  });

  it('stages imcodes-local-automation optionally by default and fails closed when requireLocalAutomation=true', () => {
    const root = makeTempDir('imcodes-la-stage-');
    const nodeExe = join(root, 'node-bin');
    const speechBin = join(root, 'speech-bin');
    const tmuxDir = makeFakeTmuxDir(root);
    writeExec(nodeExe);
    writeExec(speechBin);

    // Optional default: darwin, win32, linux succeed without localAutomationBinPath
    expect(stagePcAppResources({
      platform: 'darwin',
      nodeExePath: nodeExe,
      tmuxDir,
      speechBinPath: speechBin,
      stageDir: join(root, 'stage-darwin-opt'),
    }).localAutomationBinPath).toBeUndefined();

    expect(stagePcAppResources({
      platform: 'win32',
      nodeExePath: nodeExe,
      stageDir: join(root, 'stage-win-opt'),
      hostPlatform: 'darwin',
    }).localAutomationBinPath).toBeUndefined();

    expect(stagePcAppResources({
      platform: 'linux',
      nodeExePath: nodeExe,
      stageDir: join(root, 'stage-linux-opt'),
      hostPlatform: 'linux',
    }).localAutomationBinPath).toBeUndefined();

    // Fail-closed when missing or empty across all 3 platforms
    const emptyBin = join(root, 'empty-bin');
    writeExec(emptyBin, '');
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      expect(() => stagePcAppResources({
        platform,
        nodeExePath: nodeExe,
        tmuxDir,
        speechBinPath: speechBin,
        requireLocalAutomation: true,
        stageDir: join(root, `stage-${platform}-missing`),
        hostPlatform: platform === 'win32' ? 'darwin' : platform,
      })).toThrow(/--require-local-automation/);

      expect(() => stagePcAppResources({
        platform,
        nodeExePath: nodeExe,
        tmuxDir,
        speechBinPath: speechBin,
        localAutomationBinPath: emptyBin,
        requireLocalAutomation: true,
        stageDir: join(root, `stage-${platform}-empty`),
        hostPlatform: platform === 'win32' ? 'darwin' : platform,
      })).toThrow(/empty.*--require-local-automation/);
    }

    // Valid binaries stage cleanly as independent regular files (not symlinks)
    const macBin = join(root, 'imcodes-local-automation');
    const winBin = join(root, 'imcodes-local-automation.exe');
    writeExec(macBin, 'mach-o-universal');
    writeFileSync(winBin, 'MZ-local-auto', 'utf8');

    const macStaged = stagePcAppResources({
      platform: 'darwin',
      nodeExePath: nodeExe,
      tmuxDir,
      speechBinPath: speechBin,
      localAutomationBinPath: macBin,
      requireLocalAutomation: true,
      stageDir: join(root, 'stage-darwin-ok'),
    }).localAutomationBinPath!;
    expect(macStaged).toMatch(/imcodes-local-automation$/);
    expect(lstatSync(macStaged).isFile()).toBe(true);
    expect(lstatSync(macStaged).isSymbolicLink()).toBe(false);

    const winStaged = stagePcAppResources({
      platform: 'win32',
      nodeExePath: nodeExe,
      localAutomationBinPath: winBin,
      requireLocalAutomation: true,
      stageDir: join(root, 'stage-win-ok'),
      hostPlatform: 'darwin',
    }).localAutomationBinPath!;
    expect(winStaged).toMatch(/imcodes-local-automation\.exe$/);
    expect(lstatSync(winStaged).isFile()).toBe(true);
    expect(lstatSync(winStaged).isSymbolicLink()).toBe(false);

    const linuxStaged = stagePcAppResources({
      platform: 'linux',
      nodeExePath: nodeExe,
      localAutomationBinPath: macBin,
      requireLocalAutomation: true,
      stageDir: join(root, 'stage-linux-ok'),
      hostPlatform: 'linux',
    }).localAutomationBinPath!;
    expect(linuxStaged).toMatch(/imcodes-local-automation$/);
    expect(lstatSync(linuxStaged).isFile()).toBe(true);
    expect(lstatSync(linuxStaged).isSymbolicLink()).toBe(false);

    // Symlink inputs MUST be rejected across all 3 platforms (strict and optional modes)
    const macLink = join(root, 'imcodes-local-automation-link');
    const winLink = join(root, 'imcodes-local-automation-link.exe');
    symlinkSync(macBin, macLink);
    symlinkSync(winBin, winLink);
    for (const [platform, linkPath] of [
      ['darwin', macLink],
      ['win32', winLink],
      ['linux', macLink],
    ] as const) {
      for (const required of [true, false]) {
        expect(() => stagePcAppResources({
          platform,
          nodeExePath: nodeExe,
          tmuxDir,
          speechBinPath: speechBin,
          localAutomationBinPath: linkPath,
          requireLocalAutomation: required,
          stageDir: join(root, `stage-${platform}-link-${required}`),
          hostPlatform: platform === 'win32' ? 'darwin' : platform,
        })).toThrow(/symbolic link/);
      }
    }
  });

  it('verifies macOS imcodes-local-automation presence, codesign, and universal arm64+x86_64 archs', () => {
    const root = makeTempDir('imcodes-la-mac-verify-');
    const fakeExec = (localAutoArchs: string) => vi.fn((cmd: string, args: readonly string[]) => {
      if (cmd === 'lipo' || cmd.endsWith('/lipo')) {
        const target = args[1] ?? '';
        const archs = target.endsWith('imcodes-local-automation') ? localAutoArchs : 'x86_64 arm64';
        return `${archs}\n`;
      }
      if (cmd === 'otool' || cmd.endsWith('/otool')) {
        return `${args[args.length - 1] ?? ''}:\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1345.0.0)\n`;
      }
      if (cmd === 'codesign') return '';
      if (cmd === 'xcrun') return '';
      if (args[0] === '--version') return '1.0.0\n';
      return '';
    });

    // Optional when requireLocalAutomation=false
    const appMissing = makeFakeMacApp(join(root, 'missing'), { withLocalAutomation: false });
    expect(verifyPackagedMacosApp(appMissing, {
      execFn: fakeExec('x86_64 arm64'),
    }).localAutomationPath).toBeUndefined();

    // Missing fails when requireLocalAutomation=true
    expect(() => verifyPackagedMacosApp(appMissing, {
      execFn: fakeExec('x86_64 arm64'),
      requireLocalAutomation: true,
    })).toThrow(/imcodes-local-automation missing.*--require-local-automation/);

    // Empty fails even in optional mode AND when requireLocalAutomation=true
    const appEmpty = makeFakeMacApp(join(root, 'empty'), { withLocalAutomation: true, localAutomationContent: '' });
    expect(() => verifyPackagedMacosApp(appEmpty, {
      execFn: fakeExec('x86_64 arm64'),
      requireLocalAutomation: true,
    })).toThrow(/imcodes-local-automation is empty.*--require-local-automation/);
    expect(() => verifyPackagedMacosApp(appEmpty, {
      execFn: fakeExec('x86_64 arm64'),
      requireLocalAutomation: false,
    })).toThrow(/imcodes-local-automation is empty/);

    // Symlink inside .app bundle fails in both strict and optional modes
    const outsideMacBin = join(root, 'outside-mac-bin');
    writeExec(outsideMacBin, 'mach-o-universal');
    const appSymlink = makeFakeMacApp(join(root, 'symlink'), { withLocalAutomation: false });
    symlinkSync(outsideMacBin, join(appSymlink, 'Contents', 'Resources', 'imcodes-local-automation'));
    for (const required of [true, false]) {
      expect(() => verifyPackagedMacosApp(appSymlink, {
        execFn: fakeExec('x86_64 arm64'),
        requireLocalAutomation: required,
      })).toThrow(/symbolic link/);
    }

    // Single-arch fails when requireUniversalLocalAutomation=true
    const appSingle = makeFakeMacApp(join(root, 'single'), { withLocalAutomation: true });
    expect(() => verifyPackagedMacosApp(appSingle, {
      execFn: fakeExec('arm64'),
      requireLocalAutomation: true,
      requireUniversalLocalAutomation: true,
    })).toThrow(/universal binary.*missing \[x86_64\]/);

    // Valid universal + codesign passes
    const execUniversal = fakeExec('x86_64 arm64');
    const result = verifyPackagedMacosApp(appSingle, {
      execFn: execUniversal,
      requireLocalAutomation: true,
      requireUniversalLocalAutomation: true,
    });
    expect(result.localAutomationPath).toMatch(/Contents\/Resources\/imcodes-local-automation$/);
    expect(execUniversal).toHaveBeenCalledWith(
      'codesign',
      ['--verify', '--strict', '--verbose=2', result.localAutomationPath],
      expect.anything(),
    );
  });

  it('verifies Windows imcodes-local-automation.exe presence and Authenticode signing under requireSign', () => {
    const root = makeTempDir('imcodes-la-win-verify-');
    const winMissing = makeFakeWinDir(join(root, 'missing'), { withLocalAutomation: false });
    expect(verifyPackagedWindowsDir(winMissing, { platform: 'darwin' }).localAutomationPresent).toBe(false);
    expect(() => verifyPackagedWindowsDir(winMissing, {
      platform: 'darwin',
      requireLocalAutomation: true,
    })).toThrow(/imcodes-local-automation\.exe missing.*--require-local-automation/);

    // Empty and symlinked imcodes-local-automation.exe fail in both strict and optional modes
    const winEmpty = makeFakeWinDir(join(root, 'empty'), { withLocalAutomation: true, localAutomationContent: '' });
    for (const required of [true, false]) {
      expect(() => verifyPackagedWindowsDir(winEmpty, {
        platform: 'darwin',
        requireLocalAutomation: required,
      })).toThrow(/imcodes-local-automation\.exe is empty/);
    }
    const outsideWinBin = join(root, 'outside-win.exe');
    writeFileSync(outsideWinBin, 'MZoutside', 'utf8');
    const winSymlink = makeFakeWinDir(join(root, 'symlink'), { withLocalAutomation: false });
    const winSymlinkPath = join(winSymlink, 'resources', 'imcodes-local-automation.exe');
    symlinkSync(outsideWinBin, winSymlinkPath);
    for (const required of [true, false]) {
      expect(() => verifyPackagedWindowsDir(winSymlink, {
        platform: 'darwin',
        requireLocalAutomation: required,
      })).toThrow(/symbolic link/);
    }

    const winPresent = makeFakeWinDir(join(root, 'present'), { withLocalAutomation: true });
    const fakeVerifyExec = vi.fn(() => '');
    const azureEnv = {
      ...process.env,
      SystemRoot: 'C:\\Windows',
      AZURE_CLIENT_ID: 'cid',
      AZURE_TENANT_ID: 'tid',
      AZURE_SUBSCRIPTION_ID: 'sid',
      AZURE_CLIENT_SECRET: 'sec',
      AZURE_ARTIFACT_SIGNING_ACCOUNT: 'acct',
      AZURE_ARTIFACT_SIGNING_ENDPOINT: 'https://eus.codesigning.azure.net',
      AZURE_ARTIFACT_SIGNING_PROFILE: 'prof',
      IMCODES_AZURE_SIGNING_DLIB_PATH: 'C:\\tools\\Azure.CodeSigning.Dlib.dll',
    };
    const verified = verifyPackagedWindowsDir(winPresent, {
      platform: 'darwin',
      requireLocalAutomation: true,
      requireSign: true,
      execFn: fakeVerifyExec,
      env: azureEnv,
    });
    expect(verified.localAutomationPresent).toBe(true);
    const verifiedLocalAutoCalls = fakeVerifyExec.mock.calls.filter((call) =>
      JSON.stringify(call).includes('imcodes-local-automation.exe'),
    );
    expect(verifiedLocalAutoCalls.length).toBeGreaterThan(0);

    // Pre-sign helper signs unsigned imcodes-local-automation.exe via Verify -> Sign
    const stagedWinBin = join(winPresent, 'resources', 'imcodes-local-automation.exe');
    const modes: string[] = [];
    const signExec = vi.fn((_cmd: string, args: readonly string[]) => {
      const modeIdx = args.indexOf('-Mode');
      if (modeIdx >= 0 && args[modeIdx + 1]) modes.push(args[modeIdx + 1]);
      if (modeIdx >= 0 && args[modeIdx + 1] === 'Verify') {
        throw new Error('unsigned');
      }
      return '';
    });
    expect(ensureWindowsStagedFileSigned({
      filePath: stagedWinBin,
      requireSign: true,
      execFn: signExec,
      env: azureEnv,
      purpose: 'Windows imcodes-local-automation.exe',
    })).toEqual({ signed: true, preserved: false });
    expect(modes).toEqual(['Verify', 'Sign']);

    // ensureWindowsStagedFileSigned refuses symlink targets without invoking signing
    const neverExec = vi.fn(() => '');
    expect(() => ensureWindowsStagedFileSigned({
      filePath: winSymlinkPath,
      requireSign: true,
      execFn: neverExec,
      env: azureEnv,
      purpose: 'Windows imcodes-local-automation.exe',
    })).toThrow(/not a symbolic link/);
    expect(neverExec).not.toHaveBeenCalled();
  });

  it('tracks crates/imcodes-local-automation (ignoring target/) and shared contracts in pc-app-shell-hash', () => {
    expect(PC_APP_SHELL_DIRS).toContain('crates/imcodes-local-automation');
    expect(PC_APP_SHELL_FILES).toContain('shared/local-automation.ts');
    expect(PC_APP_SHELL_FILES).toContain('shared/proximity-unlock-proof.ts');
    expect(PC_APP_SHELL_FILES).toContain('shared/pc-screen-capture.ts');

    const root = makeTempDir('imcodes-la-hash-');
    const files: Record<string, string> = {
      'crates/imcodes-local-automation/Cargo.toml': '[package]\nname="imcodes-local-automation"\n',
      'crates/imcodes-local-automation/src/main.rs': 'fn main() {}\n',
      'crates/imcodes-local-automation/target/release/imcodes-local-automation': 'build-output',
      'shared/local-automation.ts': 'export const A = 1;\n',
      'shared/proximity-unlock-proof.ts': 'export const B = 2;\n',
      'shared/pc-screen-capture.ts': 'export const C = 3;\n',
    };
    for (const [rel, content] of Object.entries(files)) {
      const abs = join(root, rel);
      mkdirSync(join(abs, '..'), { recursive: true });
      writeFileSync(abs, content, 'utf8');
    }

    const collected = collectPcAppShellFiles(root);
    expect(collected).toEqual([
      'crates/imcodes-local-automation/Cargo.toml',
      'crates/imcodes-local-automation/src/main.rs',
      'shared/local-automation.ts',
      'shared/pc-screen-capture.ts',
      'shared/proximity-unlock-proof.ts',
    ]);
    const h0 = computePcAppShellHash({ repoRoot: root });
    // Mutating target/ build output must NOT perturb the shell hash.
    writeFileSync(join(root, 'crates/imcodes-local-automation/target/release/imcodes-local-automation'), 'changed', 'utf8');
    expect(computePcAppShellHash({ repoRoot: root })).toBe(h0);
    // Mutating crate source MUST change the shell hash.
    writeFileSync(join(root, 'crates/imcodes-local-automation/src/main.rs'), 'fn main() { println!("hi"); }\n', 'utf8');
    expect(computePcAppShellHash({ repoRoot: root })).not.toBe(h0);
  });

  it('wires setup-rust-toolchain, cargo build, lipo universal verification, and --require-local-automation in build-pc-app.yml', () => {
    const workflow = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'build-pc-app.yml'), 'utf8');
    const macSection = workflow.slice(workflow.indexOf('  build-macos:'), workflow.indexOf('  build-windows:'));
    const winSection = workflow.slice(workflow.indexOf('  build-windows:'), workflow.indexOf('  publish-r2:'));

    expect(macSection).toContain('./.github/actions/setup-rust-toolchain');
    expect(macSection).toContain('targets: aarch64-apple-darwin,x86_64-apple-darwin');
    expect(macSection).toContain('Swatinem/rust-cache@v2');
    expect(macSection).toContain('cargo build --release -p imcodes-local-automation --target aarch64-apple-darwin');
    expect(macSection).toContain('cargo build --release -p imcodes-local-automation --target x86_64-apple-darwin');
    expect(macSection).toContain('lipo -create');
    expect(macSection).toContain('lipo dist-node-exe/pc-app-local-automation/imcodes-local-automation -verify_arch arm64 x86_64');
    expect(macSection).toContain('--local-automation-bin dist-node-exe/pc-app-local-automation/imcodes-local-automation');
    expect(macSection).toContain('--require-local-automation');

    expect(winSection).toContain('./.github/actions/setup-rust-toolchain');
    expect(winSection).toContain('targets: x86_64-pc-windows-msvc');
    expect(winSection).toContain('Swatinem/rust-cache@v2');
    expect(winSection).toContain('cargo build --release -p imcodes-local-automation');
    expect(winSection).toContain('--local-automation-bin target/release/imcodes-local-automation.exe');
    expect(winSection).toContain('--require-local-automation');
  });
});
