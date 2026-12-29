import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error Plain ESM helper under scripts/
import {
  parseDaemonRuntimeTarget,
  pruneStagedNodeModulesForTarget,
} from '../../scripts/daemon-runtime-artifacts.mjs';
// @ts-expect-error Plain ESM helper under scripts/
import { stageProductionNodeModules } from '../../scripts/build-daemon-runtime.mjs';

const tempDirs: string[] = [];

function tempDir(prefix = 'imcodes-dr-prune-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('pruneStagedNodeModulesForTarget non-runtime file stripping', () => {
  it('removes .d.ts/.d.mts/.d.cts/.map/.tsbuildinfo across root, scoped, nested, and read-only packages while preserving all runtime files and directories', () => {
    const nm = join(tempDir(), 'node_modules');
    const write = (rel: string, content: string, mode?: number) => {
      const abs = join(nm, ...rel.split('/'));
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content, mode !== undefined ? { mode } : undefined);
      if (mode !== undefined && process.platform !== 'win32') {
        chmodSync(abs, mode);
      }
      return abs;
    };

    const removedSpecs: Array<[string, string, number?]> = [
      ['foo/index.d.ts', 'export declare const a: number;\n'],
      ['foo/dist/esm/index.d.mts', 'export declare const m: string;\n'],
      ['foo/dist/cjs/index.d.cts', 'export declare const c: boolean;\n'],
      ['foo/dist/UPPER.D.TS', 'export declare const u: void;\n'],
      ['foo/dist/index.js.map', '{"version":3,"mappings":""}'],
      ['foo/dist/index.mjs.map', '{"version":3}'],
      ['foo/dist/index.cjs.map', '{"version":3}'],
      ['foo/dist/index.d.ts.map', '{"version":3,"sources":[]}'],
      ['foo/tsconfig.tsbuildinfo', '{"program":{}}'],
      ['foo/readonly.d.ts', 'export declare const ro: number;\n', 0o444],
      ['@scope/bar/types/api.d.ts', 'export interface Api {}\n'],
      ['@scope/bar/lib/api.map', 'map-payload'],
      ['foo/node_modules/nested/index.d.ts', 'export type N = 1;\n'],
      ['foo/node_modules/@deep/pkg/dist/sub.d.mts', 'export type D = 2;\n'],
      ['foo/node_modules/@deep/pkg/dist/sub.js.map', '{"v":3}'],
    ];

    let expectedRemovedBytes = 0;
    const removedPaths: string[] = [];
    for (const [rel, content, mode] of removedSpecs) {
      removedPaths.push(write(rel, content, mode));
      expectedRemovedBytes += Buffer.byteLength(content);
    }

    const keptSpecs: Array<[string, string]> = [
      ['foo/package.json', '{"name":"foo","main":"dist/index.js"}\n'],
      ['foo/dist/index.js', 'export const a = 1;\n'],
      ['foo/dist/index.mjs', 'export const m = 2;\n'],
      ['foo/dist/index.cjs', 'module.exports = {};\n'],
      ['foo/native/addon.node', 'node-addon'],
      ['foo/assets/runtime.wasm', 'wasm-bytes'],
      ['foo/assets/lib.dll', 'dll-bytes'],
      ['foo/assets/lib.dylib', 'dylib-bytes'],
      ['foo/assets/lib.so', 'so-bytes'],
      ['foo/bin/tool.exe', 'exe-bytes'],
      ['foo/src/helper.ts', 'export const ts = 1;\n'],
      ['foo/src/helper.mts', 'export const mts = 1;\n'],
      ['foo/src/helper.cts', 'export const cts = 1;\n'],
      ['foo/LICENSE', 'MIT'],
      ['foo/LICENSE.md', 'MIT License'],
      ['foo/LICENSE.map', 'MIT license text overlapping .map suffix'],
      ['foo/license.d.mts', 'lowercase license overlapping .d.mts suffix'],
      ['foo/LICENSE-MIT.tsbuildinfo', 'license variant overlapping .tsbuildinfo'],
      ['foo/NOTICE', 'Notice text'],
      ['foo/NOTICE.d.ts', 'Notice text overlapping .d.ts suffix'],
      ['foo/notice.js.map', 'lowercase notice overlapping .js.map suffix'],
      ['onnxruntime-web/dist/LICENSE.map', 'ort license text overlapping .map suffix'],
      ['foo/d.ts', 'literal filename without leading dot'],
      ['foo/my.d.ts.js', 'export const ok = true;\n'],
      ['foo/map.json', '{"ok":true}'],
      // Directories whose names happen to end with .d.ts / .map must never be deleted.
      ['foo/weird.d.ts/keep.js', 'export const dirKeep = 1;\n'],
      ['foo/weird.map/keep.js', 'export const mapDirKeep = 1;\n'],
      ['@scope/bar/dist/index.js', 'export const bar = 1;\n'],
      ['foo/node_modules/nested/index.js', 'export const n = 1;\n'],
      ['foo/node_modules/@deep/pkg/dist/sub.mjs', 'export const d = 2;\n'],
    ];

    const keptPaths = keptSpecs.map(([rel, content]) => write(rel, content));

    const result = pruneStagedNodeModulesForTarget(nm, parseDaemonRuntimeTarget('win32-x64'), {
      hostOs: 'linux',
      hostArch: 'x64',
    });

    expect(result.bytesRemoved).toBe(expectedRemovedBytes);
    for (const p of removedPaths) {
      expect(existsSync(p), p).toBe(false);
    }
    for (const p of keptPaths) {
      expect(existsSync(p), p).toBe(true);
    }
  });

  it('never follows or deletes symlinked declaration/map files or symlinked package subdirs pointing outside node_modules', () => {
    const work = tempDir('imcodes-dr-prune-symlink-');
    const outside = join(work, 'outside');
    const nm = join(work, 'node_modules');
    mkdirSync(join(outside, 'types'), { recursive: true });
    mkdirSync(join(nm, 'pkg'), { recursive: true });

    const externalDts = join(outside, 'external.d.ts');
    const externalMap = join(outside, 'types', 'external.js.map');
    writeFileSync(externalDts, 'export declare const keep: true;\n');
    writeFileSync(externalMap, '{"keep":true}');

    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    symlinkSync(externalDts, join(nm, 'pkg', 'linked.d.ts'));
    symlinkSync(join(outside, 'types'), join(nm, 'pkg', 'linked-types'), linkType);

    // A regular non-runtime file inside the staged package IS still pruned.
    const realDts = join(nm, 'pkg', 'real.d.ts');
    writeFileSync(realDts, 'export declare const drop: true;\n');
    const realJs = join(nm, 'pkg', 'index.js');
    writeFileSync(realJs, 'export const ok = true;\n');

    const res = pruneStagedNodeModulesForTarget(nm, parseDaemonRuntimeTarget('linux-x64'));
    expect(res.bytesRemoved).toBe(Buffer.byteLength('export declare const drop: true;\n'));
    expect(existsSync(realDts)).toBe(false);
    expect(existsSync(realJs)).toBe(true);
    expect(existsSync(externalDts)).toBe(true);
    expect(existsSync(externalMap)).toBe(true);
    expect(readFileSync(externalDts, 'utf8')).toBe('export declare const keep: true;\n');
    expect(readFileSync(externalMap, 'utf8')).toBe('{"keep":true}');
  });

  it('prunes matching files directly under node_modules roots and @scope dirs while protecting LICENSE*/NOTICE* and symlinks', () => {
    const work = tempDir('imcodes-dr-prune-direct-');
    const outside = join(work, 'outside');
    const nm = join(work, 'node_modules');
    mkdirSync(outside, { recursive: true });
    mkdirSync(nm, { recursive: true });

    const write = (rel: string, content: string) => {
      const abs = join(nm, ...rel.split('/'));
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content);
      return abs;
    };

    const removedSpecs: Array<[string, string]> = [
      ['root.d.ts', 'export declare const r: 1;\n'],
      ['root.tsbuildinfo', '{"root":true}'],
      ['root.js.map', '{"v":3}'],
      ['@scope/root.d.ts', 'export declare const s: 1;\n'],
      ['@scope/root.js.map', '{"v":3,"s":1}'],
      ['pkg/node_modules/nested-root.d.ts', 'export declare const nr: 1;\n'],
      ['pkg/node_modules/nested-root.tsbuildinfo', '{"nr":true}'],
      ['pkg/node_modules/@nested/scope-root.js.map', '{"v":3,"ns":1}'],
      ['pkg/node_modules/@nested/dep/index.d.ts', 'export declare const dep: 1;\n'],
    ];

    let expectedRemovedBytes = 0;
    const removedPaths: string[] = [];
    for (const [rel, content] of removedSpecs) {
      removedPaths.push(write(rel, content));
      expectedRemovedBytes += Buffer.byteLength(content);
    }

    const keptSpecs: Array<[string, string]> = [
      ['LICENSE.map', 'root license'],
      ['NOTICE.d.ts', 'root notice'],
      ['@scope/LICENSE.map', 'scope license'],
      ['pkg/node_modules/NOTICE.d.ts', 'nested root notice'],
      ['pkg/node_modules/@nested/LICENSE.d.ts', 'nested scope license'],
      ['pkg/index.js', 'export const ok = 1;\n'],
      ['pkg/node_modules/@nested/dep/index.js', 'export const dep = 1;\n'],
    ];
    const keptPaths = keptSpecs.map(([rel, content]) => write(rel, content));

    // Symlinked files at root and @scope level pointing outside must never be followed or deleted.
    const extRootDts = join(outside, 'ext-root.d.ts');
    const extScopeMap = join(outside, 'ext-scope.js.map');
    writeFileSync(extRootDts, 'external root dts');
    writeFileSync(extScopeMap, 'external scope map');
    symlinkSync(extRootDts, join(nm, 'linked-root.d.ts'));
    symlinkSync(extScopeMap, join(nm, '@scope', 'linked-scope.js.map'));

    const res = pruneStagedNodeModulesForTarget(nm, parseDaemonRuntimeTarget('win32-x64'), {
      hostOs: 'linux',
      hostArch: 'x64',
    });

    expect(res.bytesRemoved).toBe(expectedRemovedBytes);
    for (const p of removedPaths) expect(existsSync(p), p).toBe(false);
    for (const p of keptPaths) expect(existsSync(p), p).toBe(true);
    expect(readFileSync(extRootDts, 'utf8')).toBe('external root dts');
    expect(readFileSync(extScopeMap, 'utf8')).toBe('external scope map');
  });

  it('matches stageProductionNodeModules behavior: keeps LICENSE.map and NOTICE.d.ts while stripping nested root/@scope junk', () => {
    const work = tempDir('imcodes-dr-stage-prune-');
    const sourceNm = join(work, 'source-nm');
    const destNm = join(work, 'dest-nm');
    mkdirSync(destNm, { recursive: true });

    const writeSrc = (rel: string, content: string) => {
      const abs = join(sourceNm, ...rel.split('/'));
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content);
      return abs;
    };

    const srcLicenseMap = writeSrc('pkg/LICENSE.map', 'Apache-2.0 License');
    const srcNoticeDts = writeSrc('pkg/NOTICE.d.ts', 'Third-party notices');
    const srcPkgIndex = writeSrc('pkg/index.js', 'export const ok = true;\n');
    const srcPkgDts = writeSrc('pkg/index.d.ts', 'export declare const ok: boolean;\n');
    const srcNestedRootDts = writeSrc('pkg/node_modules/root.d.ts', 'export declare const r: number;\n');
    const srcNestedScopeMap = writeSrc('pkg/node_modules/@scope/root.js.map', '{"version":3}');
    const srcNestedDepDts = writeSrc('pkg/node_modules/@scope/dep/index.d.ts', 'export type D = 1;\n');
    const srcNestedDepJs = writeSrc('pkg/node_modules/@scope/dep/index.js', 'export const d = 1;\n');

    stageProductionNodeModules(
      sourceNm,
      destNm,
      { packages: { 'node_modules/pkg': { version: '1.0.0' } } },
      parseDaemonRuntimeTarget('win32-x64'),
    );

    // Destination preserves LICENSE.map, NOTICE.d.ts, and JS runtime files.
    expect(readFileSync(join(destNm, 'pkg/LICENSE.map'), 'utf8')).toBe('Apache-2.0 License');
    expect(readFileSync(join(destNm, 'pkg/NOTICE.d.ts'), 'utf8')).toBe('Third-party notices');
    expect(existsSync(join(destNm, 'pkg/index.js'))).toBe(true);
    expect(existsSync(join(destNm, 'pkg/node_modules/@scope/dep/index.js'))).toBe(true);

    // Destination removes all non-runtime declaration/map files including nested root and @scope direct files.
    expect(existsSync(join(destNm, 'pkg/index.d.ts'))).toBe(false);
    expect(existsSync(join(destNm, 'pkg/node_modules/root.d.ts'))).toBe(false);
    expect(existsSync(join(destNm, 'pkg/node_modules/@scope/root.js.map'))).toBe(false);
    expect(existsSync(join(destNm, 'pkg/node_modules/@scope/dep/index.d.ts'))).toBe(false);

    // Source node_modules remains completely untouched.
    for (const src of [
      srcLicenseMap,
      srcNoticeDts,
      srcPkgIndex,
      srcPkgDts,
      srcNestedRootDts,
      srcNestedScopeMap,
      srcNestedDepDts,
      srcNestedDepJs,
    ]) {
      expect(existsSync(src), src).toBe(true);
    }
  });

  it('preserves declaration-suffixed directories, symlinks, and LICENSE.map inside onnxruntime-web/dist while stripping regular .map files', () => {
    const work = tempDir('imcodes-dr-ort-dist-');
    const outside = join(work, 'outside');
    const nm = join(work, 'node_modules');
    const dist = join(nm, 'onnxruntime-web', 'dist');
    mkdirSync(outside, { recursive: true });
    mkdirSync(join(dist, 'assets.d.ts'), { recursive: true });

    const keepJs = join(dist, 'assets.d.ts', 'keep.js');
    writeFileSync(keepJs, 'export const ortAsset = 1;\n');
    const keepRuntime = join(dist, 'ort.min.js');
    writeFileSync(keepRuntime, 'console.log("ort");\n');
    const keepLicenseMap = join(dist, 'LICENSE.map');
    writeFileSync(keepLicenseMap, 'MIT ort license');
    const dropMap = join(dist, 'ort.min.js.map');
    const dropMapContent = '{"version":3,"file":"ort.min.js"}';
    writeFileSync(dropMap, dropMapContent);

    const extTarget = join(outside, 'external.d.cts');
    writeFileSync(extTarget, 'export declare const ext: true;\n');
    const symLink = join(dist, 'link.d.cts');
    symlinkSync(extTarget, symLink);

    const res = pruneStagedNodeModulesForTarget(nm, parseDaemonRuntimeTarget('win32-x64'), {
      hostOs: 'linux',
      hostArch: 'x64',
    });

    expect(res.bytesRemoved).toBe(Buffer.byteLength(dropMapContent));
    expect(existsSync(dropMap)).toBe(false);
    expect(existsSync(keepJs)).toBe(true);
    expect(existsSync(keepRuntime)).toBe(true);
    expect(existsSync(keepLicenseMap)).toBe(true);
    expect(existsSync(symLink)).toBe(true);
    expect(readFileSync(extTarget, 'utf8')).toBe('export declare const ext: true;\n');
  });
});
