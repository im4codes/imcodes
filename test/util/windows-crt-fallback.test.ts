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
import { afterEach, describe, expect, it } from 'vitest';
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
        PATH: 'C:\\Tools;c:\\windows\\system32\\',
      },
      { platform: 'win32', nodeExecPath: nodeExe },
    );
    const pathKeys = Object.keys(deduped).filter((k) => k.toUpperCase() === 'PATH');
    expect(pathKeys).toHaveLength(1);
    expect(deduped[pathKeys[0]!]).toBe(`C:\\Windows\\System32;${bundledCrtDir}/;C:\\Tools`);
  });
});
