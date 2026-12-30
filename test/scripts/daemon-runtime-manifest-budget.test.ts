import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DAEMON_RUNTIME_MANIFEST_MAX_BYTES } from '../../shared/daemon-runtime-packages.js';
import {
  DAEMON_RUNTIME_CRITICAL_ENTRIES,
  verifyDaemonRuntimeManifest,
  writeDaemonRuntimeJson,
} from '../../scripts/daemon-runtime-artifacts.mjs';

const REPO_ROOT = resolve(__dirname, '..', '..');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeValidManifest(targetEntries: number) {
  const entrySha = 'e'.repeat(64);
  const files = [
    { path: 'node.exe', size: 10, sha256: 'c'.repeat(64), executable: true },
    ...DAEMON_RUNTIME_CRITICAL_ENTRIES.map((p) => ({
      path: p,
      size: 10,
      sha256: 'd'.repeat(64),
      executable: false,
    })),
  ];
  let i = 0;
  while (files.length < targetEntries) {
    files.push({
      path: `package/node_modules/pkg-${String(i).padStart(5, '0')}/sub/file-${String(i).padStart(5, '0')}.js`,
      size: 1,
      sha256: entrySha,
      executable: false,
    });
    i += 1;
  }
  return {
    schemaVersion: 1,
    artifact: {
      fileName: 'daemon-runtime-win32-x64.zip',
      format: 'zip',
      os: 'win32',
      arch: 'x64',
      size: 100,
      sha256: 'a'.repeat(64),
      authenticodeSignerSha256: 'f'.repeat(64),
    },
    entrypoint: { node: 'node.exe', script: 'package/dist/src/index.js' },
    toolchain: {
      nodeVersion: 'v24.16.0',
      nodeProvider: 'official-node',
      nodeArchive: 'node-v24.16.0-win-x64.zip',
      nodeArchiveSha256: 'b'.repeat(64),
    },
    build: { commit: '1234567abcdef', version: '2026.12.11498' },
    totalUncompressedBytes: (DAEMON_RUNTIME_CRITICAL_ENTRIES.length + 1) * 10 + i,
    fileCount: files.length,
    files,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('daemon-runtime manifest budget & compact JSON serialization', () => {
  it('writes compact JSON with trailing newline and accepts >4 MiB manifests within the 32 MiB budget', async () => {
    const dir = makeTempDir('dr-budget-ok-');
    const manifestPath = join(dir, 'daemon-runtime-win32-x64.manifest.json');
    const manifest = makeValidManifest(32000);
    await writeDaemonRuntimeJson(manifestPath, manifest);

    const raw = readFileSync(manifestPath, 'utf8');
    expect(raw.endsWith('\n')).toBe(true);
    expect(raw.includes('\n  ')).toBe(false);
    expect(raw.length).toBeGreaterThan(4 * 1024 * 1024);
    expect(raw.length).toBeLessThan(DAEMON_RUNTIME_MANIFEST_MAX_BYTES);
    expect(JSON.parse(raw)).toEqual(manifest);

    const verified = await verifyDaemonRuntimeManifest(manifestPath);
    expect(verified.fileCount).toBe(manifest.fileCount);
  });

  it('rejects oversized (>32 MiB), 0-byte, and symlink manifests fail-closed', async () => {
    const dir = makeTempDir('dr-budget-fail-');

    const oversizedPath = join(dir, 'oversized.manifest.json');
    writeFileSync(oversizedPath, '');
    truncateSync(oversizedPath, DAEMON_RUNTIME_MANIFEST_MAX_BYTES + 1);
    await expect(verifyDaemonRuntimeManifest(oversizedPath)).rejects.toThrow(/size invalid/i);

    const emptyPath = join(dir, 'empty.manifest.json');
    writeFileSync(emptyPath, '');
    await expect(verifyDaemonRuntimeManifest(emptyPath)).rejects.toThrow(/size invalid/i);

    const targetPath = join(dir, 'real.manifest.json');
    await writeDaemonRuntimeJson(targetPath, makeValidManifest(10));
    const linkPath = join(dir, 'link.manifest.json');
    symlinkSync(targetPath, linkPath);
    await expect(verifyDaemonRuntimeManifest(linkPath)).rejects.toThrow(/size invalid/i);
  });

  it('imports scripts/daemon-runtime-artifacts.mjs cleanly under plain node (no tsx)', () => {
    const output = execFileSync(
      process.execPath,
      ['--input-type=module', '-e', 'import "./scripts/daemon-runtime-artifacts.mjs"; console.log("OK");'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    expect(output.trim()).toBe('OK');
  });
});
