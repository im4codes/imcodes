import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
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
      'shared-api-key-bind.cjs',
      'shared-imcodes-version.cjs',
      'shared-local-automation.cjs',
      'shared-macos-daemon-launch.cjs',
      'shared-pc-app-updater.cjs',
      'shared-pc-screen-capture.cjs',
      'shared-pc-voice-global.cjs',
    ]);

    const expectedExports: Record<string, string[]> = {
      'shared-api-key-bind.cjs': ['API_KEY_SCOPE_BIND_ONLY', 'EPHEMERAL_BIND_TOKEN_ROUTE', 'USER_API_KEYS_ROUTE'],
      'shared-imcodes-version.cjs': ['parseImcodesVersion', 'compareImcodesVersions', 'isImcodesVersionOutdated'],
      'shared-local-automation.cjs': ['PC_APP_LOCAL_AUTOMATION_CHANNELS', 'createDefaultLocalAutomationConfig', 'createDefaultBluetoothConfig'],
      'shared-macos-daemon-launch.cjs': ['replacePlistProgramArguments', 'xmlEscapeText'],
      'shared-pc-app-updater.cjs': ['PC_APP_AUTO_UPDATE_STATE', 'PC_APP_UPDATER_CHANNELS', 'PC_APP_INSTALLING_RENDER_DELAY_MS'],
      'shared-pc-screen-capture.cjs': ['PC_APP_SCREEN_CAPTURE_CHANNELS', 'createDefaultPcScreenCaptureConfig', 'validateLoopbackHttpUrl'],
      'shared-pc-voice-global.cjs': ['GLOBAL_VOICE_IPC_CHANNELS', 'normalizeGlobalVoiceEnginePreference', 'extractCleanMessagePreviewText'],
    };

    for (const fileName of cjsFiles) {
      const mod = loadSingleFileIsolated<Record<string, unknown>>(path.join(srcOut, fileName), fileName);
      for (const exp of expectedExports[fileName]) {
        expect(mod[exp], `${fileName} missing export ${exp}`).toBeDefined();
      }
    }

    // Confirm multi-hop entries actually bundled their transitive local dependencies.
    const voiceBundle = compileSharedTsToStandaloneCjs({
      sourcePath: path.join(SHARED_DIR, 'pc-voice-global.ts'),
      emitDts: true,
    });
    expect(voiceBundle.bundledModules).toEqual([
      './external-mcp-hint.js',
      './pc-voice-global.js',
      './text-sanitize.js',
    ]);
    const bindBundle = compileSharedTsToStandaloneCjs({
      sourcePath: path.join(SHARED_DIR, 'api-key-bind.ts'),
    });
    expect(bindBundle.bundledModules).toEqual([
      './api-key-bind.js',
      './installer-contract.js',
      './installer-endpoints.json',
    ]);
  }, 20_000);

  it('loads compiled shared-pc-voice-global.js in a fresh isolated packaged layout without shared/ or pre-existing dist/', () => {
    const asarSim = makeTempDir('imcodes-asar-sim-');
    const simSrc = path.join(asarSim, 'dist', 'src');
    const simTypes = path.join(asarSim, 'dist', 'shared-types');
    mkdirSync(simSrc, { recursive: true });
    mkdirSync(simTypes, { recursive: true });
    writeFileSync(path.join(asarSim, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');

    // Emit fresh JSON/CJS/d.ts artifacts directly into the temp packaged layout.
    writePcAppSharedGlobalVoiceJson({
      outFile: path.join(simSrc, 'shared-pc-voice-global.json'),
      cjsOutFile: path.join(simSrc, 'shared-pc-voice-global.cjs'),
      dtsOutFile: path.join(simTypes, 'pc-voice-global.d.ts'),
    });

    // Compile the wrapper and helper fresh using apps/pc-app/tsconfig.json options.
    const tsconfigPath = path.join(PC_APP_DIR, 'tsconfig.json');
    const rawConfig = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
    if (rawConfig.error) {
      throw new Error(ts.flattenDiagnosticMessageText(rawConfig.error.messageText, '\n'));
    }
    const parsedConfig = ts.parseJsonConfigFileContent(
      {
        ...rawConfig.config,
        compilerOptions: {
          ...rawConfig.config.compilerOptions,
          outDir: path.join(asarSim, 'dist'),
          rootDir: PC_APP_DIR,
        },
        include: [],
        files: [
          path.join(PC_APP_DIR, 'src', 'shared-cjs-bundle.ts'),
          path.join(PC_APP_DIR, 'src', 'shared-pc-voice-global.ts'),
        ],
      },
      ts.sys,
      PC_APP_DIR,
    );
    const program = ts.createProgram(parsedConfig.fileNames, parsedConfig.options);
    const emitResult = program.emit();
    expect(emitResult.emitSkipped).toBe(false);
    expect(existsSync(path.join(simSrc, 'shared-pc-voice-global.js'))).toBe(true);
    expect(existsSync(path.join(simSrc, 'shared-cjs-bundle.js'))).toBe(true);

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
    const parsed = JSON.parse(out.trim()) as { keys: number; pref: unknown };
    expect(parsed.keys).toBe(Object.keys(SHARED_GLOBAL_VOICE_IPC_CHANNELS).length);
    expect(parsed.pref).toEqual(sharedNormalizeGlobalVoiceEnginePreference('local'));
  }, 20_000);

  it('handles self-referencing single module and preserves own __proto__ keys in JSON modules', () => {
    const fixtureDir = makeTempDir('imcodes-cjs-edge-');

    // Counterexample 1: single entry importing its own export via relative require.
    const selfEntry = path.join(fixtureDir, 'self-entry.ts');
    writeFileSync(
      selfEntry,
      `export function value(): string { return 'cycle-ok'; }
       export function readSelf(): string {
         // eslint-disable-next-line @typescript-eslint/no-require-imports
         const self = require('./self-entry.js') as { value: () => string };
         return self.value();
       }\n`,
      'utf8',
    );
    const selfBundle = compileSharedTsToStandaloneCjs<{ readSelf: () => string }>({
      sourcePath: selfEntry,
    });
    expect(selfBundle.bundledModules).toEqual(['./self-entry.js']);
    expect(selfBundle.loaded.readSelf()).toBe('cycle-ok');

    // Counterexample 2: valid JSON containing own "__proto__" key, signed zero (-0), and ±1e400 overflow.
    const protoJsonPath = path.join(fixtureDir, 'proto.json');
    const protoRaw = '\uFEFF{"__proto__":{"own":true},"signedZero":-0,"largeExponent":1e400,"negLargeExponent":-1e400,"ok":1}';
    writeFileSync(protoJsonPath, protoRaw, 'utf8');
    const nativeParsed = createRequire(import.meta.url)(protoJsonPath) as Record<string, unknown>;
    const jsonEntry = path.join(fixtureDir, 'json-entry.ts');
    writeFileSync(
      jsonEntry,
      `import data from './proto.json';
       export const protoData = data;\n`,
      'utf8',
    );
    const jsonBundle = compileSharedTsToStandaloneCjs<{ protoData: Record<string, unknown> }>({
      sourcePath: jsonEntry,
    });
    expect(Object.hasOwn(jsonBundle.loaded.protoData, '__proto__')).toBe(true);
    expect(JSON.stringify(jsonBundle.loaded.protoData)).toBe(JSON.stringify(nativeParsed));
    expect(Object.getPrototypeOf(jsonBundle.loaded.protoData)).toBe(Object.prototype);
    expect(Object.is(jsonBundle.loaded.protoData.signedZero, -0)).toBe(true);
    expect(Object.is(jsonBundle.loaded.protoData.signedZero, nativeParsed.signedZero)).toBe(true);
    expect(jsonBundle.loaded.protoData.largeExponent).toBe(Infinity);
    expect(jsonBundle.loaded.protoData.largeExponent).toBe(nativeParsed.largeExponent);
    expect(jsonBundle.loaded.protoData.negLargeExponent).toBe(-Infinity);
    expect(jsonBundle.loaded.protoData.negLargeExponent).toBe(nativeParsed.negLargeExponent);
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

    const fakeNodeBuiltin = path.join(fixtureDir, 'fake-node-builtin.ts');
    writeFileSync(
      fakeNodeBuiltin,
      `export function lazyLoad() {
         // @ts-ignore
         return require('node:imcodes-nonexistent-builtin');
       }\n`,
      'utf8',
    );
    expect(() => compileSharedTsToStandaloneCjs({ sourcePath: fakeNodeBuiltin })).toThrow(
      /Unsupported external non-builtin require\("node:imcodes-nonexistent-builtin"\)/,
    );

    const barePrefixedOnly = path.join(fixtureDir, 'bare-node-only.ts');
    writeFileSync(
      barePrefixedOnly,
      `export function lazyLoad() {
         // @ts-ignore
         return require('test');
       }\n`,
      'utf8',
    );
    expect(() => compileSharedTsToStandaloneCjs({ sourcePath: barePrefixedOnly })).toThrow(
      /Unsupported external non-builtin require\("test"\)/,
    );
  });
});
