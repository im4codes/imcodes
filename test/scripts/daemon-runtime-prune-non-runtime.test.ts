import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error Plain ESM helper under scripts/
import {
  parseDaemonRuntimeTarget,
  pruneStagedNodeModulesForTarget,
} from '../../scripts/daemon-runtime-artifacts.mjs';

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
      ['foo/NOTICE', 'Notice text'],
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
});
