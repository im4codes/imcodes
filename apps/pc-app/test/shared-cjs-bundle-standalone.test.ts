import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  extractCleanMessagePreviewText as sharedExtractCleanMessagePreviewText,
  GLOBAL_VOICE_IPC_CHANNELS as SHARED_GLOBAL_VOICE_IPC_CHANNELS,
  normalizeGlobalVoiceEnginePreference as sharedNormalizeGlobalVoiceEnginePreference,
} from '../../../shared/pc-voice-global.js';
import {
  EXTERNAL_MCP_EXTENSIONS_TAG,
  STARTUP_EXTERNAL_MCP_EXTENSIONS_HEADER,
} from '../../../shared/external-mcp-hint.js';
import {
  compileSharedTsToStandaloneCjs,
  resetSharedCjsBundleCacheForTests,
} from '../src/shared-cjs-bundle.js';
import { writePcAppSharedGlobalVoiceJson } from '../src/shared-pc-voice-global.js';
import { writePcAppBuildConfig } from '../scripts/write-build-config.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PC_APP_DIR = path.resolve(TEST_DIR, '..');
const REPO_ROOT = path.resolve(PC_APP_DIR, '..', '..');
const SHARED_DIR = path.join(REPO_ROOT, 'shared');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function loadSingleFileIsolated<T = Record<string, unknown>>(cjsPath: string, fileName = path.basename(cjsPath)): T {
  const isoDir = makeTempDir('imcodes-cjs-iso-');
  const pkgPath = path.join(isoDir, 'package.json');
  const destPath = path.join(isoDir, fileName);
  writeFileSync(pkgPath, JSON.stringify({ type: 'commonjs' }), 'utf8');
  writeFileSync(destPath, readFileSync(cjsPath, 'utf8'), 'utf8');
  return createRequire(pkgPath)(`./${fileName}`) as T;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
  resetSharedCjsBundleCacheForTests();
});

describe('shared-cjs-bundle standalone packaging', () => {
  it('bundles shared-pc-voice-global.cjs with transitive external-mcp-hint and text-sanitize deps (counterexample)', () => {
    const outDir = makeTempDir('imcodes-voice-cjs-out-');
    const jsonOut = path.join(outDir, 'shared-pc-voice-global.json');
    const cjsOut = path.join(outDir, 'shared-pc-voice-global.cjs');
    const dtsOut = path.join(outDir, 'shared-types', 'pc-voice-global.d.ts');

    writePcAppSharedGlobalVoiceJson({ outFile: jsonOut, cjsOutFile: cjsOut, dtsOutFile: dtsOut });
    expect(existsSync(cjsOut)).toBe(true);

    const loaded = loadSingleFileIsolated<{
      GLOBAL_VOICE_IPC_CHANNELS: Record<string, string>;
      normalizeGlobalVoiceEnginePreference: (raw: unknown) => string;
      extractCleanMessagePreviewText: (raw: string, opts?: Record<string, unknown>) => string;
    }>(cjsOut);

    expect(loaded.GLOBAL_VOICE_IPC_CHANNELS).toEqual(SHARED_GLOBAL_VOICE_IPC_CHANNELS);
    expect(loaded.normalizeGlobalVoiceEnginePreference('local')).toEqual(sharedNormalizeGlobalVoiceEnginePreference('local'));
    expect(loaded.normalizeGlobalVoiceEnginePreference('bogus')).toEqual(sharedNormalizeGlobalVoiceEnginePreference('bogus'));

    const sampleWithMcpHint = [
      `<${EXTERNAL_MCP_EXTENSIONS_TAG}>`,
      STARTUP_EXTERNAL_MCP_EXTENSIONS_HEADER,
      '- remote-tool\u0011-desc',
      `</${EXTERNAL_MCP_EXTENSIONS_TAG}>`,
      '',
      'Hello\u0007 world from voice preview',
    ].join('\n');
    expect(loaded.extractCleanMessagePreviewText(sampleWithMcpHint)).toBe(
      sharedExtractCleanMessagePreviewText(sampleWithMcpHint),
    );
    expect(loaded.extractCleanMessagePreviewText(sampleWithMcpHint)).toContain('Hello');
    expect(loaded.extractCleanMessagePreviewText(sampleWithMcpHint)).not.toContain(EXTERNAL_MCP_EXTENSIONS_TAG);
  });

  it('emits self-contained CJS files for writePcAppBuildConfig and all 7 shared TS entries load standalone', () => {
    const buildOut = makeTempDir('imcodes-build-cfg-out-');
    writePcAppBuildConfig({
      env: {},
      outFile: path.join(buildOut, 'build-config.json'),
      onWarning: () => {},
    });

    const srcOut = path.join(buildOut, 'src');
    const cjsFiles = readdirSync(srcOut).filter((name) => name.startsWith('shared-') && name.endsWith('.cjs')).sort();
    expect(cjsFiles).toEqual([
      'shared-imcodes-version.cjs',
      'shared-local-automation.cjs',
      'shared-macos-daemon-launch.cjs',
      'shared-pc-screen-capture.cjs',
      'shared-pc-voice-global.cjs',
    ]);

    const expectedExports: Record<string, string[]> = {
      'shared-imcodes-version.cjs': ['parseImcodesVersion', 'compareImcodesVersions', 'isImcodesVersionOutdated'],
      'shared-local-automation.cjs': ['PC_APP_LOCAL_AUTOMATION_CHANNELS', 'createDefaultLocalAutomationConfig', 'createDefaultBluetoothConfig'],
      'shared-macos-daemon-launch.cjs': ['replacePlistProgramArguments', 'xmlEscapeText'],
      'shared-pc-screen-capture.cjs': ['PC_APP_SCREEN_CAPTURE_CHANNELS', 'createDefaultPcScreenCaptureConfig', 'validateLoopbackHttpUrl'],
      'shared-pc-voice-global.cjs': ['GLOBAL_VOICE_IPC_CHANNELS', 'normalizeGlobalVoiceEnginePreference', 'extractCleanMessagePreviewText'],
    };

    for (const fileName of cjsFiles) {
      const mod = loadSingleFileIsolated<Record<string, unknown>>(path.join(srcOut, fileName), fileName);
      for (const exp of expectedExports[fileName]) {
        expect(mod[exp], `${fileName} missing export ${exp}`).toBeDefined();
      }
    }

    // Verify all 7 shared/*.ts modules compile to isolated standalone CJS bundles cleanly.
    const allSeven = [
      { file: 'pc-voice-global.ts', emitDts: true, minModules: 3 },
      { file: 'local-automation.ts', emitDts: true, minModules: 1 },
      { file: 'pc-screen-capture.ts', emitDts: true, minModules: 1 },
      { file: 'api-key-bind.ts', emitDts: false, minModules: 3 }, // api-key-bind -> installer-contract -> installer-endpoints.json
      { file: 'pc-app-updater.ts', emitDts: true, minModules: 1 },
      { file: 'imcodes-version.ts', emitDts: false, minModules: 1 },
      { file: 'macos-daemon-launch.ts', emitDts: false, minModules: 1 },
    ];
    for (const entry of allSeven) {
      const bundled = compileSharedTsToStandaloneCjs<Record<string, unknown>>({
        sourcePath: path.join(SHARED_DIR, entry.file),
        emitDts: entry.emitDts,
      });
      expect(bundled.bundledModules.length, entry.file).toBeGreaterThanOrEqual(entry.minModules);
      const isoDir = makeTempDir('imcodes-all7-iso-');
      const pkgPath = path.join(isoDir, 'package.json');
      const cjsPath = path.join(isoDir, `${path.basename(entry.file, '.ts')}.cjs`);
      writeFileSync(pkgPath, JSON.stringify({ type: 'commonjs' }), 'utf8');
      writeFileSync(cjsPath, bundled.cjsContent, 'utf8');
      const mod = createRequire(pkgPath)(`./${path.basename(cjsPath)}`) as Record<string, unknown>;
      expect(Object.keys(mod).length, entry.file).toBeGreaterThan(0);
    }
  }, 20_000);

  it('loads built dist/src/shared-pc-voice-global.js in a packaged layout without shared/', () => {
    const distSrc = path.join(PC_APP_DIR, 'dist', 'src');
    if (!existsSync(path.join(distSrc, 'shared-pc-voice-global.js'))) {
      throw new Error('Expected apps/pc-app/dist/src/shared-pc-voice-global.js to be built first');
    }
    const asarSim = makeTempDir('imcodes-asar-sim-');
    const simSrc = path.join(asarSim, 'dist', 'src');
    mkdirSync(simSrc, { recursive: true });
    writeFileSync(path.join(asarSim, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
    for (const name of [
      'shared-pc-voice-global.js',
      'shared-pc-voice-global.json',
      'shared-pc-voice-global.cjs',
      'shared-cjs-bundle.js',
    ]) {
      cpSync(path.join(distSrc, name), path.join(simSrc, name));
    }

    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { GLOBAL_VOICE_IPC_CHANNELS, normalizeGlobalVoiceEnginePreference } from './dist/src/shared-pc-voice-global.js';
         console.log(JSON.stringify({ keys: Object.keys(GLOBAL_VOICE_IPC_CHANNELS).length, pref: normalizeGlobalVoiceEnginePreference('local') }));`,
      ],
      { cwd: asarSim, encoding: 'utf8' },
    );
    const parsed = JSON.parse(out.trim()) as { keys: number; pref: string };
    expect(parsed.keys).toBe(Object.keys(SHARED_GLOBAL_VOICE_IPC_CHANNELS).length);
    expect(parsed.pref).toEqual(sharedNormalizeGlobalVoiceEnginePreference('local'));
  });

  it('handles nested/parent relative paths, circular imports, JSON, Node builtins, and ignores require() in strings/comments', () => {
    const fixtureDir = makeTempDir('imcodes-cjs-fixture-');
    mkdirSync(path.join(fixtureDir, 'entry', 'sub'), { recursive: true });
    mkdirSync(path.join(fixtureDir, 'common'), { recursive: true });

    writeFileSync(
      path.join(fixtureDir, 'common', 'meta.json'),
      JSON.stringify({ tag: 'imcodes-json-ok' }),
      'utf8',
    );
    writeFileSync(
      path.join(fixtureDir, 'common', 'path-util.ts'),
      `import path from 'node:path';
       export function joinTag(name: string): string {
         return path.posix.join('ok', name);
       }`,
      'utf8',
    );
    writeFileSync(
      path.join(fixtureDir, 'entry', 'sub', 'index.ts'),
      `import { cycleA } from '../cycle-a.js';
       export function fromSub(): string {
         return 'sub:' + cycleA;
       }`,
      'utf8',
    );
    writeFileSync(
      path.join(fixtureDir, 'entry', 'cycle-b.ts'),
      `import { cycleAValue } from './cycle-a.js';
       export function readCycleA(): string {
         return 'b-sees-' + cycleAValue();
       }`,
      'utf8',
    );
    writeFileSync(
      path.join(fixtureDir, 'entry', 'cycle-a.ts'),
      `import { readCycleA } from './cycle-b.js';
       export const cycleA = 'A';
       export function cycleAValue(): string { return cycleA; }
       export function runCycle(): string { return readCycleA(); }`,
      'utf8',
    );
    const entryPath = path.join(fixtureDir, 'entry', 'main.ts');
    writeFileSync(
      entryPath,
      `import meta from '../common/meta.json';
       import { joinTag } from '../common/path-util.js';
       import { fromSub } from './sub/index.js';
       import { runCycle } from './cycle-a.js';
       // Comment mentioning require('./not-real.js')
       export const literalRequire = "require('./also-not-real.js')";
       export const regexRequire = /require\\('\\.\\/regex-fake\\.js'\\)/;
       export function summary() {
         return {
           tag: meta.tag,
           joined: joinTag('x'),
           sub: fromSub(),
           cycle: runCycle(),
           literalRequire,
           matchesRegex: regexRequire.test("require('./regex-fake.js')"),
         };
       }`,
      'utf8',
    );

    const bundled = compileSharedTsToStandaloneCjs<{
      summary: () => {
        tag: string;
        joined: string;
        sub: string;
        cycle: string;
        literalRequire: string;
        matchesRegex: boolean;
      };
    }>({ sourcePath: entryPath });

    expect(bundled.resolvedDependencyCount).toBeGreaterThanOrEqual(4);
    expect(bundled.loaded.summary()).toEqual({
      tag: 'imcodes-json-ok',
      joined: 'ok/x',
      sub: 'sub:A',
      cycle: 'b-sees-A',
      literalRequire: "require('./also-not-real.js')",
      matchesRegex: true,
    });

    // Transitive dependency modification must invalidate cache
    writeFileSync(
      path.join(fixtureDir, 'common', 'meta.json'),
      JSON.stringify({ tag: 'imcodes-json-updated' }),
      'utf8',
    );
    const rebundled = compileSharedTsToStandaloneCjs<{
      summary: () => { tag: string };
    }>({ sourcePath: entryPath });
    expect(rebundled.loaded.summary().tag).toBe('imcodes-json-updated');
  });

  it('fails closed on unresolved relative, non-builtin external, and dynamic require calls', () => {
    const fixtureDir = makeTempDir('imcodes-cjs-fail-');

    const missingRel = path.join(fixtureDir, 'missing-rel.ts');
    writeFileSync(
      missingRel,
      `// @ts-ignore\nconst x = require('./does-not-exist.js');\nexport const val = x;\n`,
      'utf8',
    );
    expect(() => compileSharedTsToStandaloneCjs({ sourcePath: missingRel })).toThrow(
      /Unresolved relative require\("\.\/does-not-exist\.js"\)/,
    );

    const externalPkg = path.join(fixtureDir, 'external-pkg.ts');
    writeFileSync(
      externalPkg,
      `// @ts-ignore\nconst pkg = require('some-non-builtin-pkg');\nexport const val = pkg;\n`,
      'utf8',
    );
    expect(() => compileSharedTsToStandaloneCjs({ sourcePath: externalPkg })).toThrow(
      /Unsupported external non-builtin require\("some-non-builtin-pkg"\)/,
    );

    const dynamicReq = path.join(fixtureDir, 'dynamic-req.ts');
    writeFileSync(
      dynamicReq,
      `export function load(name: string) { return (require as any)(name); }\n`,
      'utf8',
    );
    expect(() => compileSharedTsToStandaloneCjs({ sourcePath: dynamicReq })).toThrow(
      /Unsupported dynamic require/,
    );
  });
});
