import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertUniversalBinaryCompat,
  assertWeakLinkedFramework,
  compareMacosVersions,
  FORBIDDEN_LEGACY_MACOS_SYMBOLS,
  LEGACY_OCU_LOCK_PATH,
  LEGACY_OCU_PATCH_PATH,
  loadUpstreamLock,
  parseMachoMinOsVersions,
  parseSwiftCompilerVersion,
  parseSwiftToolsVersion,
  resolveSwiftDeveloperDir,
} from '../../scripts/build-macos-legacy-open-computer-use.mjs';

const ROOT = resolve(__dirname, '..', '..');
const tempDirs: string[] = [];

function createTempBinary(): string {
  const dir = mkdtempSync(join(tmpdir(), 'imcodes-ocu-compat-test-'));
  tempDirs.push(dir);
  const bin = join(dir, 'OpenComputerUseLegacy');
  writeFileSync(bin, 'fake-macho');
  return bin;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('macOS 12+ legacy OpenComputerUse builder & CI wiring', () => {
  it('pins the exact MIT upstream commit and macOS 12 compat patch', () => {
    const lock = loadUpstreamLock(LEGACY_OCU_LOCK_PATH);
    expect(lock).toEqual({
      repository: 'https://github.com/iFurySt/open-computer-use.git',
      version: '1.1.6',
      commit: '0da1c69712a64048136419c51aa80b0f68c59104',
      license: 'MIT',
      minMacosVersion: '12.0',
    });
    expect(existsSync(LEGACY_OCU_PATCH_PATH)).toBe(true);
    const patch = readFileSync(LEGACY_OCU_PATCH_PATH, 'utf8');
    expect(patch).toContain('.macOS(.v12)');
    expect(patch).toContain('"-weak_framework", "-Xlinker", "ScreenCaptureKit"');
    expect(patch).toContain('NSBezierPath(rect: dirtyRect).fill()');
    expect(patch).toContain('CGWindowListCreateImage');
    expect(patch).toContain('if #available(macOS 14.0, *)');
    expect(patch).toContain('CADisplayLink');
  });

  it('parses and compares Mach-O minimum macOS versions across load commands', () => {
    expect(compareMacosVersions('12.0', '12.0')).toBe(0);
    expect(compareMacosVersions('12.0', '12.3')).toBe(-1);
    expect(compareMacosVersions('14.0', '12.0')).toBe(1);

    expect(parseMachoMinOsVersions(`
Load command 9
      cmd LC_BUILD_VERSION
  cmdsize 32
 platform 1
    minos 12.0
      sdk 26.5
`)).toEqual(['12.0']);

    expect(parseMachoMinOsVersions(`
Load command 9
      cmd LC_VERSION_MIN_MACOSX
  cmdsize 16
  version 10.15
      sdk 14.0
`)).toEqual(['10.15']);
  });

  it('enforces weak-linked ScreenCaptureKit and rejects hard-linked references', () => {
    expect(() => assertWeakLinkedFramework(
      '\t/System/Library/Frameworks/ScreenCaptureKit.framework/Versions/A/ScreenCaptureKit (compatibility version 1.0.0, current version 1.0.0, weak)\n',
      'ScreenCaptureKit',
    )).not.toThrow();

    expect(() => assertWeakLinkedFramework(
      '\t/System/Library/Frameworks/AppKit.framework/Versions/C/AppKit (compatibility version 45.0.0, current version 2685.0.0)\n',
      'ScreenCaptureKit',
    )).not.toThrow();

    expect(() => assertWeakLinkedFramework(
      '\t/System/Library/Frameworks/ScreenCaptureKit.framework/Versions/A/ScreenCaptureKit (compatibility version 1.0.0, current version 1.0.0)\n',
      'ScreenCaptureKit',
    )).toThrow(/weak-linked/u);
  });

  it('validates Universal 2 slices, rejects minos > 12.0, forbidden AppKit symbols, and hard-linked ScreenCaptureKit', () => {
    const bin = createTempBinary();
    const lipoCalls: string[][] = [];
    const okTool = (file: string, args: readonly string[]) => {
      if (file === '/usr/bin/lipo') {
        lipoCalls.push([...args]);
        expect(args[1]).toBe('-verify_arch');
        expect(args).toHaveLength(3);
        return '';
      }
      if (file === '/usr/bin/otool' && args.includes('-l')) {
        return '      cmd LC_BUILD_VERSION\n    minos 12.0\n      sdk 26.5\n';
      }
      if (file === '/usr/bin/nm') return '_NSLog\n';
      if (file === '/usr/bin/otool' && args.includes('-L')) {
        return '\t/System/Library/Frameworks/ScreenCaptureKit.framework/Versions/A/ScreenCaptureKit (compatibility version 1.0.0, current version 1.0.0, weak)\n';
      }
      return '';
    };

    expect(() => assertUniversalBinaryCompat({ binaryPath: bin, maxMinos: '12.0', runTool: okTool })).not.toThrow();
    expect(lipoCalls).toEqual([
      [bin, '-verify_arch', 'arm64'],
      [bin, '-verify_arch', 'x86_64'],
    ]);

    // Reject missing slice when lipo -verify_arch fails for one architecture
    expect(() => assertUniversalBinaryCompat({
      binaryPath: bin,
      maxMinos: '12.0',
      runTool: (file, args) => {
        if (file === '/usr/bin/lipo' && args[2] === 'x86_64') {
          throw new Error('missing x86_64 slice');
        }
        return okTool(file, args);
      },
    })).toThrow(/missing x86_64 slice/u);

    // Reject minos 14.0 on x86_64 slice
    expect(() => assertUniversalBinaryCompat({
      binaryPath: bin,
      maxMinos: '12.0',
      runTool: (file, args) => {
        if (file === '/usr/bin/otool' && args.includes('-l') && args.includes('x86_64')) {
          return '      cmd LC_BUILD_VERSION\n    minos 14.0\n      sdk 26.5\n';
        }
        return okTool(file, args);
      },
    })).toThrow(/announces minos 14\.0, expected <= 12\.0/u);

    // Reject crashing AppKit CGRect.fill symbol
    expect(() => assertUniversalBinaryCompat({
      binaryPath: bin,
      maxMinos: '12.0',
      runTool: (file, args) => {
        if (file === '/usr/bin/nm' && args.includes('x86_64')) {
          return `${FORBIDDEN_LEGACY_MACOS_SYMBOLS[0]}\n`;
        }
        return okTool(file, args);
      },
    })).toThrow(/forbidden macOS 14\+ symbol/u);

    // Reject hard-linked ScreenCaptureKit
    expect(() => assertUniversalBinaryCompat({
      binaryPath: bin,
      maxMinos: '12.0',
      runTool: (file, args) => {
        if (file === '/usr/bin/otool' && args.includes('-L') && args.includes('x86_64')) {
          return '\t/System/Library/Frameworks/ScreenCaptureKit.framework/Versions/A/ScreenCaptureKit (compatibility version 1.0.0, current version 1.0.0)\n';
        }
        return okTool(file, args);
      },
    })).toThrow(/weak-linked/u);
  });

  it('wires macOS legacy OCU build before build:node-exe in ci.yml and build-node-exe.yml without altering official upstream copy', () => {
    for (const file of ['.github/workflows/ci.yml', '.github/workflows/build-node-exe.yml']) {
      const workflow = readFileSync(join(ROOT, file), 'utf8');
      const buildLegacy = workflow.indexOf('node scripts/build-macos-legacy-open-computer-use.mjs');
      const buildExe = workflow.indexOf('run: npm run build:node-exe');
      expect(buildLegacy, file).toBeGreaterThan(-1);
      expect(buildExe, file).toBeGreaterThan(buildLegacy);
      expect(workflow, file).toContain('IMCODES_MACOS_LEGACY_OCU_BINARY=');
      expect(workflow, file).toContain('IMCODES_REQUIRE_MACOS_LEGACY_OCU=1');
    }

    const copyHelper = readFileSync(join(ROOT, 'scripts', 'copy-computer-use-helper.mjs'), 'utf8');
    expect(copyHelper).toContain("const macosBundleId = 'com.ifuryst.opencomputeruse'");
    expect(copyHelper).toContain("const macosTeamId = 'J9P29FA5BX'");

    const onboardingHeader = readFileSync(join(ROOT, 'native', 'macos-remote-desktop', 'macos_permission_onboarding.h'), 'utf8');
    const onboardingMm = readFileSync(join(ROOT, 'native', 'macos-remote-desktop', 'macos_permission_onboarding.mm'), 'utf8');
    expect(onboardingHeader).toContain('kAiDeskComputerUseLegacyHelperName[] =');
    expect(onboardingHeader).toContain('"OpenComputerUseLegacy"');
    expect(onboardingMm).toContain('SelectComputerUseHelperNameForDarwinRelease');
    expect(onboardingMm).toContain('::uname(&system_info)');
    expect(onboardingMm).toContain('major >= 21 && major < 23');
  });

  it('parses Swift tools version headers and Swift compiler --version output', () => {
    expect(parseSwiftToolsVersion('// swift-tools-version: 6.2\nimport PackageDescription\n')).toBe('6.2');
    expect(parseSwiftToolsVersion('\uFEFF  //swift-tools-version:6.2.0\n')).toBe('6.2.0');
    expect(parseSwiftToolsVersion('import PackageDescription\n')).toBeNull();

    expect(parseSwiftCompilerVersion('Apple Swift version 6.2 (swiftlang-6.2.0)\nTarget: x86_64-apple-macosx')).toBe('6.2');
    expect(
      parseSwiftCompilerVersion(
        'swift-driver version: 1.120.5 Apple Swift version 6.1.0 (swiftlang-6.1.0.110.21 clang-1700.0.13.3)',
      ),
    ).toBe('6.1.0');
    expect(parseSwiftCompilerVersion('no compiler version here')).toBeNull();
  });

  it('resolves a compatible DEVELOPER_DIR when active Swift is older than swift-tools-version', () => {
    const fakeApps = mkdtempSync(join(tmpdir(), 'imcodes-fake-apps-'));
    tempDirs.push(fakeApps);

    const makeXcode = (name: string) => {
      const devDir = join(fakeApps, name, 'Contents', 'Developer');
      mkdirSync(devDir, { recursive: true });
      return devDir;
    };

    const dev164 = makeXcode('Xcode_16.4.app');
    const dev261 = makeXcode('Xcode_26.1.1.app');
    const dev263 = makeXcode('Xcode_26.3.app');
    const devUnversioned = makeXcode('Xcode.app');
    symlinkSync(join(fakeApps, 'Xcode_26.3.app'), join(fakeApps, 'Xcode_26.3.0.app'));

    // 1. Null/absent requiredVersion or active Swift >= required skips scanning completely
    expect(resolveSwiftDeveloperDir({
      requiredVersion: null,
      applicationsDir: fakeApps,
      runTool: () => {
        throw new Error('should not invoke swift');
      },
    })).toBeUndefined();

    const activeCalls: string[] = [];
    expect(resolveSwiftDeveloperDir({
      requiredVersion: '6.2',
      currentEnv: { PATH: '/usr/bin' },
      applicationsDir: join(fakeApps, 'nonexistent'),
      runTool: (file, args) => {
        activeCalls.push(`${file} ${args.join(' ')}`);
        return 'Apple Swift version 6.2.1 (swiftlang-6.2.1)';
      },
    })).toBeUndefined();
    expect(activeCalls).toEqual(['swift --version']);

    // 2. Active Swift 6.1.0 < 6.2 selects highest compatible Xcode (deduplicating Xcode_26.3.0.app symlink)
    const probed: Array<string | undefined> = [];
    const selected = resolveSwiftDeveloperDir({
      requiredVersion: '6.2',
      currentEnv: { PATH: '/usr/bin' },
      applicationsDir: fakeApps,
      runTool: (_file, _args, opts) => {
        const devDir = (opts?.env as Record<string, string | undefined> | undefined)?.DEVELOPER_DIR;
        probed.push(devDir);
        if (!devDir) return 'swift-driver version: 1.120.5 Apple Swift version 6.1.0';
        if (devDir === dev263) return 'Apple Swift version 6.2.4';
        if (devDir === dev261) return 'Apple Swift version 6.2.0';
        if (devDir === dev164 || devDir === devUnversioned) return 'Apple Swift version 6.1.0';
        throw new Error(`unexpected bundle probe: ${devDir}`);
      },
    });
    expect(selected).toBe(dev263);
    expect(probed).toEqual([undefined, dev263]);

    // 3. Broken highest candidate does not abort probing next compatible Xcode
    const fallbackSelected = resolveSwiftDeveloperDir({
      requiredVersion: '6.2',
      currentEnv: {},
      applicationsDir: fakeApps,
      runTool: (_file, _args, opts) => {
        const devDir = (opts?.env as Record<string, string | undefined> | undefined)?.DEVELOPER_DIR;
        if (!devDir) return 'Apple Swift version 6.1.0';
        if (devDir === dev263) throw new Error('corrupt bundle');
        if (devDir === dev261) return 'Apple Swift version 6.2.0';
        return 'Apple Swift version 6.1.0';
      },
    });
    expect(fallbackSelected).toBe(dev261);

    // 4. Explicit incompatible DEVELOPER_DIR throws cleanly without falling back to /Applications
    expect(() => resolveSwiftDeveloperDir({
      requiredVersion: '6.2',
      currentEnv: { DEVELOPER_DIR: dev164 },
      applicationsDir: fakeApps,
      runTool: (_file, _args, opts) => {
        const devDir = (opts?.env as Record<string, string | undefined> | undefined)?.DEVELOPER_DIR;
        expect(devDir).toBe(dev164);
        return 'Apple Swift version 6.1.0';
      },
    })).toThrow(/Explicit DEVELOPER_DIR=.*Swift 6\.1\.0.*6\.2/u);

    // 5. No compatible Xcode installed throws clear diagnostic listing probed paths and handles missing dir
    const probedFail: Array<string | undefined> = [];
    expect(() => resolveSwiftDeveloperDir({
      requiredVersion: '6.2',
      currentEnv: {},
      applicationsDir: fakeApps,
      runTool: (_file, _args, opts) => {
        const devDir = (opts?.env as Record<string, string | undefined> | undefined)?.DEVELOPER_DIR;
        probedFail.push(devDir);
        return 'Apple Swift version 6.1.0';
      },
    })).toThrow(/No Swift toolchain satisfies swift-tools-version 6\.2.*Xcode_26\.3\.app.*Xcode\.app/su);
    // Notice symlink Xcode_26.3.0.app was deduplicated, so only 4 unique bundles were probed
    expect(probedFail).toEqual([undefined, dev263, dev261, dev164, devUnversioned]);

    expect(() => resolveSwiftDeveloperDir({
      requiredVersion: '6.2',
      currentEnv: {},
      applicationsDir: join(fakeApps, 'missing-dir'),
      runTool: () => 'Apple Swift version 6.1.0',
    })).toThrow(/probed DEVELOPER_DIR paths: none/u);
  });
});
