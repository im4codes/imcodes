import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { IMCODES_HOME_ENV } from '../../shared/imcodes-home-env.js';
import { TENCENT_NPM_MIRROR_REGISTRY } from '../../shared/npm-registry.js';
import { WINDOWS_CRT_DLL_FILENAMES } from '../../shared/windows-crt-dlls.js';
import {
  augmentEnvWithBundledNodeToolchain,
  buildBundledNodeToolchainEnvOverrides,
  resolveBundledNodeBinDir,
  resolveBundledNpmCliJs,
  resolveBundledNpxCliJs,
} from '../../src/util/bundled-npm.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('bundled npm/npx runtime resolution and env augmentation', () => {
  it('resolves bundled npm-cli.js / npx-cli.js strictly beside POSIX node without reading ambient PATH', () => {
    const root = makeTempDir('imcodes-bundled-posix-');
    const rtDir = join(root, 'daemon-runtime');
    const binDir = join(rtDir, 'bin');
    const npmBinDir = join(rtDir, 'lib', 'node_modules', 'npm', 'bin');
    const ambientDir = join(root, 'ambient');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(npmBinDir, { recursive: true });
    mkdirSync(ambientDir, { recursive: true });

    const nodeBin = join(binDir, 'node');
    const npxWrapper = join(binDir, 'npx');
    const npmCli = join(npmBinDir, 'npm-cli.js');
    const npxCli = join(npmBinDir, 'npx-cli.js');
    const ambientNpmCli = join(ambientDir, 'npm-cli.js');
    writeFileSync(nodeBin, 'fake-node');
    writeFileSync(npxWrapper, '#!/bin/sh\n');
    writeFileSync(npmCli, '// npm');
    writeFileSync(npxCli, '// npx');
    writeFileSync(ambientNpmCli, '// ambient');

    expect(resolveBundledNpmCliJs(nodeBin, { npm_execpath: ambientNpmCli })).toBe(npmCli);
    expect(resolveBundledNpxCliJs(nodeBin, { PATH: ambientDir })).toBe(npxCli);
    expect(resolveBundledNodeBinDir({ nodeExecPath: nodeBin, platform: 'linux' })).toBe(binDir);

    // Incomplete bundle missing `bin/npx` shim does not report a PATH directory.
    rmSync(npxWrapper);
    expect(resolveBundledNodeBinDir({ nodeExecPath: nodeBin, platform: 'linux' })).toBe('');
  });

  it('appends bundled node bin at the END of PATH so system node/npx are never hijacked', () => {
    const root = makeTempDir('imcodes-bundled-path-order-');
    const rtDir = join(root, 'runtime');
    const binDir = join(rtDir, 'bin');
    const npmBinDir = join(rtDir, 'lib', 'node_modules', 'npm', 'bin');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(npmBinDir, { recursive: true });
    const nodeBin = join(binDir, 'node');
    writeFileSync(nodeBin, 'fake-node');
    writeFileSync(join(binDir, 'npx'), '#!/bin/sh\n');
    writeFileSync(join(npmBinDir, 'npm-cli.js'), '// npm');
    writeFileSync(join(npmBinDir, 'npx-cli.js'), '// npx');

    // System PATH present -> bundled bin MUST be appended AFTER system entries.
    const withSystem = augmentEnvWithBundledNodeToolchain(
      { PATH: '/usr/local/bin:/usr/bin', LANG: 'en_US.UTF-8' },
      { nodeExecPath: nodeBin, platform: 'linux', configRegistry: null },
    );
    expect(withSystem.PATH).toBe(`/usr/local/bin:/usr/bin:${binDir}`);
    expect(withSystem.npm_config_registry).toBeUndefined();

    // Clean machine (empty PATH) -> still adds bundled bin so `npx` resolves cleanly.
    const cleanMachine = augmentEnvWithBundledNodeToolchain(
      { PATH: '' },
      { nodeExecPath: nodeBin, platform: 'linux', configRegistry: null },
    );
    expect(cleanMachine.PATH).toBe(binDir);

    // Deduplicates if already on PATH (ignoring trailing slash).
    const alreadyPresent = augmentEnvWithBundledNodeToolchain(
      { PATH: `/usr/bin:${binDir}/` },
      { nodeExecPath: nodeBin, platform: 'linux', configRegistry: null },
    );
    expect(alreadyPresent.PATH).toBe(`/usr/bin:${binDir}/`);
  });

  it('deduplicates Windows Path and PATH keys case-insensitively and handles Windows bundle layout', () => {
    const root = makeTempDir('imcodes-bundled-win-');
    const npmBinDir = join(root, 'node_modules', 'npm', 'bin');
    mkdirSync(npmBinDir, { recursive: true });
    const winNode = join(root, 'node.exe');
    writeFileSync(winNode, 'fake-win-node');
    writeFileSync(join(root, 'npx.cmd'), '@ECHO off\r\n');
    writeFileSync(join(npmBinDir, 'npm-cli.js'), '// npm');
    writeFileSync(join(npmBinDir, 'npx-cli.js'), '// npx');

    const winEnv = augmentEnvWithBundledNodeToolchain(
      {
        Path: 'C:\\Windows\\System32;C:\\Windows',
        PATH: 'C:\\Tools;c:\\windows\\system32\\',
      },
      { nodeExecPath: winNode, platform: 'win32', configRegistry: null },
    );
    const pathKeys = Object.keys(winEnv).filter((k) => k.toUpperCase() === 'PATH');
    expect(pathKeys).toHaveLength(1);
    expect(winEnv[pathKeys[0]!]).toBe(`C:\\Windows\\System32;C:\\Windows;C:\\Tools;${root}`);
  });

  it('respects explicit npm_config_registry / NPM_CONFIG_REGISTRY while injecting Tencent mirror fallback for CN env/install.json', () => {
    const root = makeTempDir('imcodes-bundled-registry-');
    const stateDir = join(root, 'state');
    const binDir = join(root, 'rt', 'bin');
    const npmBinDir = join(root, 'rt', 'lib', 'node_modules', 'npm', 'bin');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(npmBinDir, { recursive: true });
    const nodeBin = join(binDir, 'node');
    writeFileSync(nodeBin, 'node');
    writeFileSync(join(binDir, 'npx'), '#!/bin/sh\n');
    writeFileSync(join(npmBinDir, 'npm-cli.js'), '// npm');
    writeFileSync(join(npmBinDir, 'npx-cli.js'), '// npx');

    // Explicit user NPM_CONFIG_REGISTRY must never be overwritten.
    const explicitUpper = augmentEnvWithBundledNodeToolchain(
      {
        PATH: '/usr/bin',
        NPM_CONFIG_REGISTRY: 'https://private.npm.example/',
        LANG: 'zh_CN.UTF-8',
      },
      { nodeExecPath: nodeBin, platform: 'linux' },
    );
    expect(explicitUpper.NPM_CONFIG_REGISTRY).toBe('https://private.npm.example/');
    expect(explicitUpper.npm_config_registry).toBeUndefined();

    // Reads ~/.imcodes/install.json mirror config when env does not set registry.
    writeFileSync(join(stateDir, 'install.json'), JSON.stringify({ npmRegistry: TENCENT_NPM_MIRROR_REGISTRY }));
    const fromInstallJson = augmentEnvWithBundledNodeToolchain(
      { PATH: '/usr/bin', [IMCODES_HOME_ENV]: stateDir, LANG: 'en_US.UTF-8' },
      { nodeExecPath: nodeBin, platform: 'linux' },
    );
    expect(fromInstallJson.npm_config_registry).toBe(TENCENT_NPM_MIRROR_REGISTRY);

    // Override computation adds only changed PATH and mirror registry when needed.
    const overrides = buildBundledNodeToolchainEnvOverrides(
      { IMCODES_SESSION: 'deck_test_brain' },
      {
        baseEnv: { PATH: '/usr/bin', LANG: 'zh_CN.UTF-8' },
        nodeExecPath: nodeBin,
        platform: 'linux',
        configRegistry: null,
      },
    );
    expect(overrides).toEqual({
      IMCODES_SESSION: 'deck_test_brain',
      PATH: `/usr/bin:${binDir}`,
      npm_config_registry: TENCENT_NPM_MIRROR_REGISTRY,
    });
  });

  it('demotes standalone daemon-runtime dirs (current/bin and releases/ver/bin) AFTER system dirs on PATH', () => {
    const root = makeTempDir('imcodes-standalone-demote-');
    const releaseRoot = join(root, 'daemon-runtime', 'releases', '0.1.2');
    const releaseBin = join(releaseRoot, 'bin');
    const oldReleaseRoot = join(root, 'daemon-runtime', 'releases', '0.1.1');
    const oldReleaseBin = join(oldReleaseRoot, 'bin');
    const currentRoot = join(root, 'daemon-runtime', 'current');
    const currentBin = join(currentRoot, 'bin');
    const npmBinDir = join(releaseRoot, 'lib', 'node_modules', 'npm', 'bin');
    mkdirSync(releaseBin, { recursive: true });
    mkdirSync(oldReleaseBin, { recursive: true });
    mkdirSync(npmBinDir, { recursive: true });
    mkdirSync(join(releaseRoot, 'package', 'dist', 'src'), { recursive: true });
    mkdirSync(join(oldReleaseRoot, 'package', 'dist', 'src'), { recursive: true });
    writeFileSync(join(releaseRoot, 'package', 'package.json'), JSON.stringify({ name: 'imcodes', version: '0.1.2' }));
    writeFileSync(join(releaseRoot, 'package', 'dist', 'src', 'index.js'), 'export {};\n');
    writeFileSync(join(oldReleaseRoot, 'package', 'package.json'), JSON.stringify({ name: 'imcodes', version: '0.1.1' }));
    writeFileSync(join(oldReleaseRoot, 'package', 'dist', 'src', 'index.js'), 'export {};\n');
    writeFileSync(join(releaseBin, 'node'), 'fake-node');
    writeFileSync(join(releaseBin, 'npx'), '#!/bin/sh\n');
    writeFileSync(join(npmBinDir, 'npm-cli.js'), '// npm');
    writeFileSync(join(npmBinDir, 'npx-cli.js'), '// npx');
    symlinkSync(releaseRoot, currentRoot);

    const augmented = augmentEnvWithBundledNodeToolchain(
      { PATH: `${oldReleaseBin}:${releaseBin}:${currentBin}:/usr/local/bin:/usr/bin`, Path: '/unrelated/custom/var' },
      { nodeExecPath: join(currentBin, 'node'), platform: 'linux', configRegistry: null },
    );
    // Standalone dirs move strictly AFTER system dirs (and current/release symlink alias deduplicates), while POSIX `Path` stays untouched!
    expect(augmented.PATH).toBe(`/usr/local/bin:/usr/bin:${currentBin}:${oldReleaseBin}`);
    expect(augmented.Path).toBe('/unrelated/custom/var');
  });

  it('prevents dual Windows Path/PATH overrides and forwards daemon-level registry into sparse overrides', () => {
    const root = makeTempDir('imcodes-win-sparse-');
    const npmBinDir = join(root, 'node_modules', 'npm', 'bin');
    mkdirSync(npmBinDir, { recursive: true });
    mkdirSync(join(root, 'package', 'dist', 'src'), { recursive: true });
    writeFileSync(join(root, 'package', 'package.json'), JSON.stringify({ name: 'imcodes', version: '0.1.2' }));
    writeFileSync(join(root, 'package', 'dist', 'src', 'index.js'), 'export {};\n');
    const winNode = join(root, 'node.exe');
    writeFileSync(winNode, 'fake-win-node');
    writeFileSync(join(root, 'npx.cmd'), '@ECHO off\r\n');
    writeFileSync(join(npmBinDir, 'npm-cli.js'), '// npm');
    writeFileSync(join(npmBinDir, 'npx-cli.js'), '// npx');

    // Counterexample: baseEnv uses Windows `Path` (including bundled dir) while extraEnv passes uppercase `PATH`.
    const baseEnv = {
      Path: `C:\\Windows\\System32;${root}`,
      npm_config_registry: TENCENT_NPM_MIRROR_REGISTRY,
    };
    const overrides = buildBundledNodeToolchainEnvOverrides(
      { PATH: 'C:\\agent\\bin' },
      { baseEnv, nodeExecPath: winNode, platform: 'win32', configRegistry: null },
    );
    expect(Object.keys(overrides).filter((k) => k.toUpperCase() === 'PATH')).toEqual(['Path']);
    expect(overrides.Path).toBe(`C:\\agent\\bin;${root}`);
    // Sparse overrides MUST still carry daemon's active npm_config_registry for pre-existing mux hosts.
    expect(overrides.npm_config_registry).toBe(TENCENT_NPM_MIRROR_REGISTRY);
    const mergedWithBase = { ...baseEnv, ...overrides };
    expect(Object.keys(mergedWithBase).filter((k) => k.toUpperCase() === 'PATH')).toEqual(['Path']);

    // Empty lowercase npm_config_registry='' in baseEnv does not hide explicit NPM_CONFIG_REGISTRY.
    const explicitOverrides = buildBundledNodeToolchainEnvOverrides(
      {},
      {
        baseEnv: {
          PATH: '/usr/bin',
          npm_config_registry: '',
          NPM_CONFIG_REGISTRY: 'https://corp.npm.example/',
          LANG: 'zh_CN.UTF-8',
        },
        nodeExecPath: winNode,
        platform: 'win32',
        preferMirror: true,
      },
    );
    expect(explicitOverrides.NPM_CONFIG_REGISTRY).toBe('https://corp.npm.example/');
    expect(explicitOverrides.npm_config_registry).toBeUndefined();
  });

  it('matches full-env augmentation when extraEnv carries IMCODES_NPM_REGISTRY, Chinese LANG, or overrides base registry', () => {
    const root = makeTempDir('imcodes-sparse-equiv-');
    const binDir = join(root, 'rt', 'bin');
    const npmBinDir = join(root, 'rt', 'lib', 'node_modules', 'npm', 'bin');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(npmBinDir, { recursive: true });
    const nodeBin = join(binDir, 'node');
    writeFileSync(nodeBin, 'node');
    writeFileSync(join(binDir, 'npx'), '#!/bin/sh\n');
    writeFileSync(join(npmBinDir, 'npm-cli.js'), '// npm');
    writeFileSync(join(npmBinDir, 'npx-cli.js'), '// npx');

    // Case 1: IMCODES_NPM_REGISTRY=tencent in session extraEnv when baseEnv is en_US.UTF-8.
    const baseEn = { PATH: '/usr/bin', LANG: 'en_US.UTF-8' };
    const extraAlias = { IMCODES_NPM_REGISTRY: 'tencent' };
    const fullAlias = augmentEnvWithBundledNodeToolchain(
      { ...baseEn, ...extraAlias },
      { nodeExecPath: nodeBin, platform: 'linux', configRegistry: null },
    );
    const sparseAlias = buildBundledNodeToolchainEnvOverrides(extraAlias, {
      baseEnv: baseEn,
      nodeExecPath: nodeBin,
      platform: 'linux',
      configRegistry: null,
    });
    expect(fullAlias.npm_config_registry).toBe(TENCENT_NPM_MIRROR_REGISTRY);
    expect(sparseAlias.npm_config_registry).toBe(fullAlias.npm_config_registry);

    // Case 2: Chinese LANG in session extraEnv when baseEnv is en_US.UTF-8.
    const extraZh = { LANG: 'zh_CN.UTF-8' };
    const fullZh = augmentEnvWithBundledNodeToolchain(
      { ...baseEn, ...extraZh },
      { nodeExecPath: nodeBin, platform: 'linux', configRegistry: null },
    );
    const sparseZh = buildBundledNodeToolchainEnvOverrides(extraZh, {
      baseEnv: baseEn,
      nodeExecPath: nodeBin,
      platform: 'linux',
      configRegistry: null,
    });
    expect(fullZh.npm_config_registry).toBe(TENCENT_NPM_MIRROR_REGISTRY);
    expect(sparseZh.npm_config_registry).toBe(fullZh.npm_config_registry);

    // Case 3: Session extraEnv overrides baseEnv's mirror with explicit NPM_CONFIG_REGISTRY.
    const baseWithMirror = { PATH: '/usr/bin', LANG: 'zh_CN.UTF-8', npm_config_registry: TENCENT_NPM_MIRROR_REGISTRY };
    const extraExplicitUpper = { NPM_CONFIG_REGISTRY: 'https://example.org/' };
    const sparseExplicit = buildBundledNodeToolchainEnvOverrides(extraExplicitUpper, {
      baseEnv: baseWithMirror,
      nodeExecPath: nodeBin,
      platform: 'linux',
      configRegistry: null,
    });
    expect(sparseExplicit.NPM_CONFIG_REGISTRY).toBe('https://example.org/');
    expect(sparseExplicit.npm_config_registry).toBeUndefined();
  });

  it('appends isolated vc-crt after bundled bin on Windows only when System32 is missing CRT DLLs', () => {
    const root = makeTempDir('imcodes-bundled-win-crt-');
    const rtDir = join(root, 'daemon-runtime');
    const npmBinDir = join(rtDir, 'node_modules', 'npm', 'bin');
    const crtDir = join(rtDir, 'vc-crt');
    const winRoot = join(root, 'Windows');
    const sys32 = join(winRoot, 'System32');
    mkdirSync(npmBinDir, { recursive: true });
    mkdirSync(crtDir, { recursive: true });
    mkdirSync(sys32, { recursive: true });

    const winNode = join(rtDir, 'node.exe');
    writeFileSync(winNode, 'fake-win-node');
    writeFileSync(join(rtDir, 'npx.cmd'), '@ECHO off\r\n');
    writeFileSync(join(rtDir, 'daemon-runtime.files.json'), '{}');
    writeFileSync(join(npmBinDir, 'npm-cli.js'), '// npm');
    writeFileSync(join(npmBinDir, 'npx-cli.js'), '// npx');
    for (const dll of WINDOWS_CRT_DLL_FILENAMES) {
      writeFileSync(join(crtDir, dll), `bundled:${dll}`);
    }

    // Missing System32 CRT DLLs -> appends vc-crt strictly AFTER rtDir at END of PATH.
    const missingEnv = augmentEnvWithBundledNodeToolchain(
      { SystemRoot: winRoot, Path: 'C:\\Tools;C:\\Windows\\System32' },
      { nodeExecPath: winNode, platform: 'win32', configRegistry: null, systemRoot: winRoot },
    );
    expect(missingEnv.Path).toBe(`C:\\Tools;C:\\Windows\\System32;${rtDir};${crtDir}`);

    // Re-augmenting first output AND building sparse overrides MUST keep vc-crt strictly last (single entry).
    const reaugmented = augmentEnvWithBundledNodeToolchain(
      missingEnv,
      { nodeExecPath: winNode, platform: 'win32', configRegistry: null, systemRoot: winRoot },
    );
    expect(reaugmented.Path).toBe(`C:\\Tools;C:\\Windows\\System32;${rtDir};${crtDir}`);

    const sparseOverrides = buildBundledNodeToolchainEnvOverrides(
      { EXTRA_FLAG: '1' },
      {
        baseEnv: { ...missingEnv, Path: `${crtDir}/;C:\\Tools;C:\\Windows\\System32;${rtDir}` },
        nodeExecPath: winNode,
        platform: 'win32',
        configRegistry: null,
        systemRoot: winRoot,
      },
    );
    expect(sparseOverrides.Path).toBe(`C:\\Tools;C:\\Windows\\System32;${rtDir};${crtDir}`);

    // Complete System32 CRT DLLs -> no vc-crt appended.
    for (const dll of WINDOWS_CRT_DLL_FILENAMES) {
      writeFileSync(join(sys32, dll), `sys32:${dll}`);
    }
    const completeEnv = augmentEnvWithBundledNodeToolchain(
      { SystemRoot: winRoot, Path: 'C:\\Tools;C:\\Windows\\System32' },
      { nodeExecPath: winNode, platform: 'win32', configRegistry: null, systemRoot: winRoot },
    );
    expect(completeEnv.Path).toBe(`C:\\Tools;C:\\Windows\\System32;${rtDir}`);
  });
});
