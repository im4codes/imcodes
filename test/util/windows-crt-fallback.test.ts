import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WINDOWS_CRT_DLL_FILENAMES, WINDOWS_CRT_SUBDIR } from '../../shared/windows-crt-dlls.js';
import {
  augmentEnvWithWindowsCrtFallback,
  isSystemWindowsCrtComplete,
  resolveWindowsCrtFallbackDir,
} from '../../src/util/windows-crt-fallback.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'imcodes-win-crt-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeAllCrtDlls(dir: string, tag = 'crt'): void {
  mkdirSync(dir, { recursive: true });
  for (const name of WINDOWS_CRT_DLL_FILENAMES) {
    writeFileSync(join(dir, name), `${tag}:${name}`);
  }
}

function writeFakeRuntimeMarker(runtimeDir: string): string {
  mkdirSync(runtimeDir, { recursive: true });
  const nodeExe = join(runtimeDir, 'node.exe');
  writeFileSync(nodeExe, 'fake-node');
  writeFileSync(join(runtimeDir, 'daemon-runtime.files.json'), '{}');
  return nodeExe;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('windows-crt-fallback', () => {
  it('is a complete no-op on non-Windows platforms', () => {
    const root = makeTempDir();
    const stateDir = join(root, 'state');
    const resourcesDir = join(root, 'resources');
    writeAllCrtDlls(resourcesDir);

    for (const platform of ['linux', 'darwin'] as const) {
      expect(isSystemWindowsCrtComplete({ platform, systemRoot: join(root, 'win') })).toBe(true);
      expect(resolveWindowsCrtFallbackDir({
        platform,
        systemRoot: join(root, 'win'),
        pcAppResourcesDir: resourcesDir,
        stateDir,
      })).toBe('');
      const base = { PATH: '/usr/local/bin:/usr/bin' };
      expect(augmentEnvWithWindowsCrtFallback(base, {
        platform,
        systemRoot: join(root, 'win'),
        pcAppResourcesDir: resourcesDir,
        stateDir,
      })).toEqual(base);
    }
    expect(existsSync(join(stateDir, WINDOWS_CRT_SUBDIR))).toBe(false);
  });

  it('returns empty and leaves PATH unchanged when System32 already has all 4 CRT DLLs', () => {
    const root = makeTempDir();
    const winRoot = join(root, 'Windows');
    writeAllCrtDlls(join(winRoot, 'System32'), 'sys32');
    const runtimeDir = join(root, 'daemon-runtime');
    const nodeExe = writeFakeRuntimeMarker(runtimeDir);
    writeAllCrtDlls(join(runtimeDir, WINDOWS_CRT_SUBDIR), 'bundled');
    const stateDir = join(root, 'state');

    expect(isSystemWindowsCrtComplete({ platform: 'win32', systemRoot: winRoot })).toBe(true);
    expect(resolveWindowsCrtFallbackDir({
      platform: 'win32',
      systemRoot: winRoot,
      nodeExecPath: nodeExe,
      stateDir,
    })).toBe('');

    const env = { SystemRoot: winRoot, PATH: 'C:\\Windows\\System32;C:\\Tools' };
    expect(augmentEnvWithWindowsCrtFallback(env, {
      platform: 'win32',
      nodeExecPath: nodeExe,
      stateDir,
    })).toEqual(env);
    expect(existsSync(join(stateDir, WINDOWS_CRT_SUBDIR))).toBe(false);
  });

  it('mounts bundled <runtime>/vc-crt at END of PATH when System32 is partially populated', () => {
    const root = makeTempDir();
    const winRoot = join(root, 'Windows');
    mkdirSync(join(winRoot, 'System32'), { recursive: true });
    // Present vcruntime140.dll only; missing the other 3 DLLs.
    writeFileSync(join(winRoot, 'System32', 'vcruntime140.dll'), 'sys32:vcruntime140.dll');

    const runtimeDir = join(root, 'daemon-runtime');
    const nodeExe = writeFakeRuntimeMarker(runtimeDir);
    const bundledCrtDir = join(runtimeDir, WINDOWS_CRT_SUBDIR);
    writeAllCrtDlls(bundledCrtDir, 'bundled');

    expect(isSystemWindowsCrtComplete({ platform: 'win32', systemRoot: winRoot })).toBe(false);
    expect(resolveWindowsCrtFallbackDir({
      platform: 'win32',
      systemRoot: winRoot,
      nodeExecPath: nodeExe,
    })).toBe(bundledCrtDir);

    const augmented = augmentEnvWithWindowsCrtFallback(
      { SystemRoot: winRoot, PATH: 'C:\\Windows\\System32;C:\\Tools' },
      { platform: 'win32', nodeExecPath: nodeExe },
    );
    expect(augmented.PATH).toBe(`C:\\Windows\\System32;C:\\Tools;${bundledCrtDir}`);
  });

  it('materializes ONLY allowlisted regular non-symlink CRT DLLs from sibling resources/ into <stateDir>/vc-crt/', () => {
    const root = makeTempDir();
    const winRoot = join(root, 'Windows');
    mkdirSync(join(winRoot, 'System32'), { recursive: true });
    const resourcesDir = join(root, 'resources');
    const runtimeDir = join(resourcesDir, 'daemon-runtime');
    const stateDir = join(root, 'state');
    const nodeExe = writeFakeRuntimeMarker(runtimeDir);
    mkdirSync(resourcesDir, { recursive: true });

    // 2 valid CRT DLLs, 1 0-byte CRT DLL, 1 symlink CRT DLL, plus disallowed files.
    writeFileSync(join(resourcesDir, 'vcruntime140.dll'), 'valid-vcruntime140');
    writeFileSync(join(resourcesDir, 'msvcp140.dll'), 'valid-msvcp140');
    writeFileSync(join(resourcesDir, 'vcruntime140_1.dll'), '');
    const outsideSecret = join(root, 'outside.dll');
    writeFileSync(outsideSecret, 'not-allowed-symlink-target');
    symlinkSync(outsideSecret, join(resourcesDir, 'msvcp140_1.dll'));
    writeFileSync(join(resourcesDir, 'onnxruntime.dll'), 'ort');
    writeFileSync(join(resourcesDir, 'DirectML.dll'), 'dml');
    writeFileSync(join(resourcesDir, 'vcruntime140d.dll'), 'debug');
    writeFileSync(join(resourcesDir, 'imcodes.exe'), 'exe');

    const resolved = resolveWindowsCrtFallbackDir({
      platform: 'win32',
      systemRoot: winRoot,
      nodeExecPath: nodeExe,
      stateDir,
    });
    const expectedDir = join(stateDir, WINDOWS_CRT_SUBDIR);
    expect(resolved).toBe(expectedDir);
    expect(resolved).not.toBe(resourcesDir);
    expect(readdirSync(expectedDir).sort()).toEqual(['msvcp140.dll', 'vcruntime140.dll']);
    expect(readFileSync(join(expectedDir, 'vcruntime140.dll'), 'utf8')).toBe('valid-vcruntime140');

    // Idempotent second call preserves matching-size file inode.
    const beforeIno = statSync(join(expectedDir, 'vcruntime140.dll')).ino;
    expect(resolveWindowsCrtFallbackDir({
      platform: 'win32',
      systemRoot: winRoot,
      nodeExecPath: nodeExe,
      stateDir,
    })).toBe(expectedDir);
    expect(statSync(join(expectedDir, 'vcruntime140.dll')).ino).toBe(beforeIno);

    // Replaces a symlink planted at destination atomically with a regular file.
    rmSync(join(expectedDir, 'vcruntime140.dll'));
    symlinkSync(outsideSecret, join(expectedDir, 'vcruntime140.dll'));
    expect(resolveWindowsCrtFallbackDir({
      platform: 'win32',
      systemRoot: winRoot,
      nodeExecPath: nodeExe,
      stateDir,
    })).toBe(expectedDir);
    expect(lstatSync(join(expectedDir, 'vcruntime140.dll')).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(expectedDir, 'vcruntime140.dll'), 'utf8')).toBe('valid-vcruntime140');
  });

  it('falls back to already-materialized <stateDir>/vc-crt and rejects symlinked target dirs', () => {
    const root = makeTempDir();
    const winRoot = join(root, 'Windows');
    mkdirSync(join(winRoot, 'System32'), { recursive: true });
    const stateDir = join(root, 'state');
    const preDir = join(stateDir, WINDOWS_CRT_SUBDIR);
    writeAllCrtDlls(preDir, 'pre');

    expect(resolveWindowsCrtFallbackDir({
      platform: 'win32',
      systemRoot: winRoot,
      nodeExecPath: join(root, 'plain', 'node.exe'),
      stateDir,
    })).toBe(preDir);

    // Symlinked <stateDir>/vc-crt must be rejected.
    const symStateDir = join(root, 'sym-state');
    mkdirSync(symStateDir, { recursive: true });
    const outsideDir = join(root, 'outside');
    writeAllCrtDlls(outsideDir, 'outside');
    symlinkSync(outsideDir, join(symStateDir, WINDOWS_CRT_SUBDIR));
    const resourcesDir = join(root, 'resources');
    writeAllCrtDlls(resourcesDir, 'res');

    expect(resolveWindowsCrtFallbackDir({
      platform: 'win32',
      systemRoot: winRoot,
      pcAppResourcesDir: resourcesDir,
      stateDir: symStateDir,
    })).toBe('');
  });

  it('handles unwritable stateDir gracefully without throwing and deduplicates mixed-case Path/PATH', () => {
    const root = makeTempDir();
    const winRoot = join(root, 'Windows');
    mkdirSync(join(winRoot, 'System32'), { recursive: true });
    const resourcesDir = join(root, 'resources');
    writeAllCrtDlls(resourcesDir, 'res');

    // A regular file where stateDir should be guarantees mkdirSync fails cleanly even as root.
    const blockingFile = join(root, 'not-a-dir');
    writeFileSync(blockingFile, 'blocker');
    expect(() => resolveWindowsCrtFallbackDir({
      platform: 'win32',
      systemRoot: winRoot,
      pcAppResourcesDir: resourcesDir,
      stateDir: blockingFile,
    })).not.toThrow();
    expect(resolveWindowsCrtFallbackDir({
      platform: 'win32',
      systemRoot: winRoot,
      pcAppResourcesDir: resourcesDir,
      stateDir: blockingFile,
    })).toBe('');

    const runtimeDir = join(root, 'rt');
    const nodeExe = writeFakeRuntimeMarker(runtimeDir);
    const bundledCrtDir = join(runtimeDir, WINDOWS_CRT_SUBDIR);
    writeAllCrtDlls(bundledCrtDir, 'bundled');

    const deduped = augmentEnvWithWindowsCrtFallback(
      {
        SystemRoot: winRoot,
        Path: `C:\\Windows\\System32;${bundledCrtDir}/`,
        PATH: `C:\\Tools;c:\\windows\\system32\\;${bundledCrtDir.toUpperCase()}`,
      },
      { platform: 'win32', nodeExecPath: nodeExe },
    );
    const pathKeys = Object.keys(deduped).filter((k) => k.toUpperCase() === 'PATH');
    expect(pathKeys).toHaveLength(1);
    expect(deduped[pathKeys[0]!]).toBe(`C:\\Windows\\System32;C:\\Tools;${bundledCrtDir}`);
  });

  it('rejects contaminated vc-crt dirs across direct, materialized-target, and cached-state paths without deleting unknown files', () => {
    const root = makeTempDir();
    const winRoot = join(root, 'Windows');
    mkdirSync(join(winRoot, 'System32'), { recursive: true });
    const outsideTarget = join(root, 'outside.dll');
    writeFileSync(outsideTarget, 'outside-target');

    // 1. Direct <runtime>/vc-crt containing imcodes.exe -> rejected; falls through to clean sibling resources/ -> state/vc-crt.
    const resourcesDir = join(root, 'resources');
    const runtimeDir = join(resourcesDir, 'daemon-runtime');
    const cleanStateDir = join(root, 'clean-state');
    const nodeExe = writeFakeRuntimeMarker(runtimeDir);
    const directCrtDir = join(runtimeDir, WINDOWS_CRT_SUBDIR);
    writeAllCrtDlls(directCrtDir, 'direct');
    writeFileSync(join(directCrtDir, 'imcodes.exe'), 'unexpected-exe');
    writeAllCrtDlls(resourcesDir, 'res');

    const fallbackFromCleanRes = resolveWindowsCrtFallbackDir({
      platform: 'win32',
      systemRoot: winRoot,
      nodeExecPath: nodeExe,
      stateDir: cleanStateDir,
    });
    expect(fallbackFromCleanRes).toBe(join(cleanStateDir, WINDOWS_CRT_SUBDIR));
    expect(existsSync(join(directCrtDir, 'imcodes.exe'))).toBe(true);

    // Direct <runtime>/vc-crt containing a symlinked secondary DLL -> rejected.
    const symDirectRoot = join(root, 'sym-direct-rt');
    const symDirectNode = writeFakeRuntimeMarker(symDirectRoot);
    const symDirectCrt = join(symDirectRoot, WINDOWS_CRT_SUBDIR);
    mkdirSync(symDirectCrt, { recursive: true });
    writeFileSync(join(symDirectCrt, 'vcruntime140.dll'), 'valid-primary');
    symlinkSync(outsideTarget, join(symDirectCrt, 'msvcp140.dll'));
    expect(resolveWindowsCrtFallbackDir({
      platform: 'win32',
      systemRoot: winRoot,
      nodeExecPath: symDirectNode,
      stateDir: join(root, 'empty-state-1'),
    })).toBe('');

    // 2. Pre-existing state/vc-crt containing valid primary + onnxruntime.dll + symlink secondary DLL:
    //    rejected for BOTH materialization from resources/ AND pure cached reuse, leaving unknown files intact.
    const dirtyStateDir = join(root, 'dirty-state');
    const dirtyCrtDir = join(dirtyStateDir, WINDOWS_CRT_SUBDIR);
    mkdirSync(dirtyCrtDir, { recursive: true });
    writeFileSync(join(dirtyCrtDir, 'vcruntime140.dll'), 'valid-primary');
    writeFileSync(join(dirtyCrtDir, 'onnxruntime.dll'), 'contaminant-ort');
    symlinkSync(outsideTarget, join(dirtyCrtDir, 'msvcp140.dll'));

    expect(resolveWindowsCrtFallbackDir({
      platform: 'win32',
      systemRoot: winRoot,
      pcAppResourcesDir: resourcesDir,
      stateDir: dirtyStateDir,
    })).toBe('');
    expect(resolveWindowsCrtFallbackDir({
      platform: 'win32',
      systemRoot: winRoot,
      nodeExecPath: join(root, 'plain', 'node.exe'),
      stateDir: dirtyStateDir,
    })).toBe('');
    expect(existsSync(join(dirtyCrtDir, 'onnxruntime.dll'))).toBe(true);
    expect(lstatSync(join(dirtyCrtDir, 'msvcp140.dll')).isSymbolicLink()).toBe(true);

    // 3. Cached state/vc-crt containing ONLY allowlisted names, where secondary DLL is a symlink
    //    and source has NO secondary DLL to replace it -> rejected.
    const symCachedStateDir = join(root, 'sym-cached-state');
    const symCachedCrtDir = join(symCachedStateDir, WINDOWS_CRT_SUBDIR);
    const primaryOnlyRes = join(root, 'primary-only-res');
    mkdirSync(symCachedCrtDir, { recursive: true });
    mkdirSync(primaryOnlyRes, { recursive: true });
    writeFileSync(join(symCachedCrtDir, 'vcruntime140.dll'), 'valid-primary');
    symlinkSync(outsideTarget, join(symCachedCrtDir, 'msvcp140.dll'));
    writeFileSync(join(primaryOnlyRes, 'vcruntime140.dll'), 'valid-primary');

    expect(resolveWindowsCrtFallbackDir({
      platform: 'win32',
      systemRoot: winRoot,
      pcAppResourcesDir: primaryOnlyRes,
      stateDir: symCachedStateDir,
    })).toBe('');
    expect(resolveWindowsCrtFallbackDir({
      platform: 'win32',
      systemRoot: winRoot,
      nodeExecPath: join(root, 'plain', 'node.exe'),
      stateDir: symCachedStateDir,
    })).toBe('');
  });

  it('stages atomic temp files outside vc-crt/ so an interrupted copy recovers cleanly on next start', async () => {
    const root = makeTempDir();
    const winRoot = join(root, 'Windows');
    mkdirSync(join(winRoot, 'System32'), { recursive: true });
    const resourcesDir = join(root, 'resources');
    const runtimeDir = join(resourcesDir, 'daemon-runtime');
    const stateDir = join(root, 'state');
    const nodeExe = writeFakeRuntimeMarker(runtimeDir);
    writeAllCrtDlls(resourcesDir, 'res');

    // Simulate a hard crash right after the first copyFileSync succeeds and before renameSync executes.
    const stagedTempPaths: string[] = [];
    vi.resetModules();
    vi.doMock('node:fs', async () => {
      const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
      return {
        ...actual,
        renameSync: (src: Parameters<typeof actual.renameSync>[0], dest: Parameters<typeof actual.renameSync>[1]) => {
          stagedTempPaths.push(String(src));
          // Leave the staged temp file on disk as if the process died before renameSync.
          if (stagedTempPaths.length === 1) {
            throw new Error('simulated crash before rename');
          }
          return actual.renameSync(src, dest);
        },
      };
    });
    try {
      const crashMod = await import('../../src/util/windows-crt-fallback.js');
      // Copy 1 throws inside renameSync (caught & cleaned up by normal error handler);
      // also verify a leftover temp file manually left in stateDir never blocks recovery.
      crashMod.resolveWindowsCrtFallbackDir({
        platform: 'win32',
        systemRoot: winRoot,
        nodeExecPath: nodeExe,
        stateDir,
      });
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }

    const crtDir = join(stateDir, WINDOWS_CRT_SUBDIR);
    expect(stagedTempPaths.length).toBeGreaterThan(0);
    // Every staged temp file MUST live in the parent stateDir, never inside vc-crt/.
    for (const tmp of stagedTempPaths) {
      expect(tmp.startsWith(`${stateDir}/`)).toBe(true);
      expect(tmp.startsWith(`${crtDir}/`)).toBe(false);
    }

    // Plant an uncleaned crash-leftover temp file in stateDir (matching real SIGKILL before renameSync).
    const leftoverTmp = join(stateDir, `.${WINDOWS_CRT_SUBDIR}.vcruntime140.dll.99999.deadbeef.tmp`);
    writeFileSync(leftoverTmp, 'partial-temp');
    // Reset vc-crt/ to empty as it would be after a hard crash on the very first DLL.
    rmSync(crtDir, { recursive: true, force: true });
    mkdirSync(crtDir, { recursive: true });

    const recovered = resolveWindowsCrtFallbackDir({
      platform: 'win32',
      systemRoot: winRoot,
      nodeExecPath: nodeExe,
      stateDir,
    });
    expect(recovered).toBe(crtDir);
    expect(readdirSync(crtDir).sort()).toEqual([...WINDOWS_CRT_DLL_FILENAMES].sort());
    expect(existsSync(leftoverTmp)).toBe(true);
    // Verify a stray .tmp inside vc-crt/ itself is still strictly rejected by the allowlist.
    const poisonedDir = join(root, 'poisoned-state');
    mkdirSync(join(poisonedDir, WINDOWS_CRT_SUBDIR), { recursive: true });
    writeFileSync(join(poisonedDir, WINDOWS_CRT_SUBDIR, '.vcruntime140.dll.1.tmp'), 'stray');
    expect(resolveWindowsCrtFallbackDir({
      platform: 'win32',
      systemRoot: winRoot,
      pcAppResourcesDir: resourcesDir,
      stateDir: poisonedDir,
    })).toBe('');
  });
});
