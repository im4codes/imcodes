import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CONTROLLED_NODE_ARTIFACT_ASSETS,
  CONTROLLED_NODE_ARTIFACT_HEADERS,
  CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_FILENAME,
  CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_SCHEMA_VERSION,
  controlledNodeReleaseArtifactEntryKey,
} from '../../shared/controlled-node-artifacts.js';
import { DAEMON_RUNTIME_MANIFEST_MAX_BYTES } from '../../shared/daemon-runtime-packages.js';
import { desktopReleaseTargetManifestFilename } from '../../shared/desktop-release-manifest.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { USER_STATUS } from '../../shared/user-status.js';
import { DAEMON_RUNTIME_CRITICAL_ENTRIES } from '../../scripts/daemon-runtime-artifacts.mjs';
import { createEnrollRoutes } from '../src/routes/enroll.js';
import { sha256Hex } from '../src/security/crypto.js';
import {
  createArtifactCatalog,
  openDaemonRuntimeArtifact,
} from '../src/services/controlled-node-artifact-catalog.js';
import {
  invalidateR2ReleaseManifestCache,
  invalidateReleaseArtifactsManifestCache,
} from '../src/services/controlled-node-artifact-distribution.js';
import type { Env } from '../src/env.js';

const tempDirs: string[] = [];
const prevEnvDir = process.env.IMCODES_NODE_EXE_DIR;
const FOUR_MIB = 4 * 1024 * 1024;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function buildOversizedValidManifestBytes(version: string, archiveBytes: Buffer, minBytes: number): Buffer {
  const archiveName = 'daemon-runtime-win32-x64.zip';
  const entrySha = 'e'.repeat(64);
  const files: Array<{ path: string; size: number; sha256: string; executable: boolean }> = [
    { path: 'node.exe', size: 10, sha256: 'c'.repeat(64), executable: true },
    ...DAEMON_RUNTIME_CRITICAL_ENTRIES.map((p) => ({
      path: p,
      size: 10,
      sha256: 'd'.repeat(64),
      executable: false,
    })),
  ];
  let i = 0;
  // Each padded entry is ~170 bytes in compact JSON; ~31k entries produces > 5 MiB.
  const targetCount = Math.ceil(minBytes / 170);
  while (files.length < targetCount) {
    files.push({
      path: `package/node_modules/pkg-${String(i).padStart(5, '0')}/sub/runtime-module-${String(i).padStart(5, '0')}.js`,
      size: 1,
      sha256: entrySha,
      executable: false,
    });
    i += 1;
  }
  const manifest = {
    schemaVersion: 1,
    artifact: {
      fileName: archiveName,
      format: 'zip',
      os: 'win32',
      arch: 'x64',
      size: archiveBytes.length,
      sha256: sha256(archiveBytes),
      authenticodeSignerSha256: 'a'.repeat(64),
    },
    entrypoint: { node: 'node.exe', script: 'package/dist/src/index.js' },
    toolchain: {
      nodeVersion: 'v24.16.0',
      nodeProvider: 'official-node',
      nodeArchive: 'node-v24.16.0-win-x64.zip',
      nodeArchiveSha256: 'b'.repeat(64),
    },
    build: { commit: '1234567abcdef', version },
    totalUncompressedBytes: (DAEMON_RUNTIME_CRITICAL_ENTRIES.length + 1) * 10 + i,
    fileCount: files.length,
    files,
  };
  const bytes = Buffer.from(`${JSON.stringify(manifest)}\n`, 'utf8');
  expect(bytes.length).toBeGreaterThan(FOUR_MIB);
  expect(bytes.length).toBeLessThan(DAEMON_RUNTIME_MANIFEST_MAX_BYTES);
  return bytes;
}

function writeReleaseMetadata(dir: string, version: string, archiveBytes: Buffer) {
  const archiveName = 'daemon-runtime-win32-x64.zip';
  const archiveSha = sha256(archiveBytes);
  const releaseManifest = {
    schemaVersion: 1,
    releaseVersion: version,
    gitSha: '1234567abcdef',
    generatedAt: new Date().toISOString(),
    targets: {
      'win32-x64': {
        target: 'win32-x64',
        os: 'win32',
        arch: 'x64',
        components: {
          'imcodes-node': {
            component: 'imcodes-node',
            version,
            fileName: 'imcodes-node.exe',
            sha256: '1'.repeat(64),
            sizeBytes: 123,
            compat: { os: 'win32', arch: 'x64', authenticodeSignerSha256: 'a'.repeat(64) },
          },
          'remote-desktop': {
            component: 'remote-desktop',
            version,
            fileName: 'imcodes-remote-desktop-worker.exe',
            sha256: '2'.repeat(64),
            sizeBytes: 456,
            compat: { os: 'win32', arch: 'x64', protocolVersion: 2, authenticodeSignerSha256: 'a'.repeat(64) },
          },
          'open-computer-use': {
            component: 'open-computer-use',
            version,
            fileName: 'open-computer-use.exe',
            sha256: '3'.repeat(64),
            sizeBytes: 789,
            compat: { os: 'win32', arch: 'x64', authenticodeSignerSha256: 'a'.repeat(64) },
          },
          'daemon-runtime': {
            component: 'daemon-runtime',
            version,
            fileName: archiveName,
            sha256: archiveSha,
            sizeBytes: archiveBytes.length,
            compat: { os: 'win32', arch: 'x64', nodeVersion: 'v24.16.0', authenticodeSignerSha256: 'a'.repeat(64) },
          },
        },
      },
    },
  };
  writeFileSync(join(dir, desktopReleaseTargetManifestFilename('win32-x64')), JSON.stringify(releaseManifest));

  const key = controlledNodeReleaseArtifactEntryKey({
    asset: CONTROLLED_NODE_ARTIFACT_ASSETS.DAEMON_RUNTIME,
    os: 'win',
    arch: 'x64',
  });
  writeFileSync(
    join(dir, CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_FILENAME),
    JSON.stringify({
      schemaVersion: CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_SCHEMA_VERSION,
      version,
      generatedAt: new Date().toISOString(),
      artifacts: {
        [key]: {
          asset: CONTROLLED_NODE_ARTIFACT_ASSETS.DAEMON_RUNTIME,
          assetFilename: archiveName,
          relativePath: `daemon-runtime/${archiveName}`,
          sha256: archiveSha,
          sizeBytes: archiveBytes.length,
          version,
          os: 'win',
          arch: 'x64',
          authenticodeSignerSha256: 'a'.repeat(64),
        },
      },
    }),
  );
  invalidateReleaseArtifactsManifestCache(dir);
}

function makeEnrollApp(token: string) {
  const catalog = createArtifactCatalog();
  const routes = createEnrollRoutes(catalog);
  const app = new Hono<{ Bindings: Env }>();
  const mockDb = {
    queryOne: async (_sql: string, params: unknown[]) => (
      params[0] === 'srv-win'
        ? {
            id: 'srv-win',
            token_hash: sha256Hex(token),
            node_role: NODE_ROLE.FULL,
            revoked_at: null,
            os: 'win',
            arch: 'x64',
            abi_profile: 'modern',
            owner_status: USER_STATUS.ACTIVE,
          }
        : null
    ),
    execute: async () => ({ changes: 1 }),
  };
  app.use('*', async (c, next) => {
    (c as unknown as { env: Record<string, unknown> }).env = {
      DB: mockDb,
      JWT_SIGNING_KEY: 'test-key-32-chars-padding-123456',
      BOT_ENCRYPTION_KEY: '0'.repeat(32),
      SERVER_URL: 'https://app.im.codes',
      ALLOWED_ORIGINS: '',
      TRUSTED_PROXIES: '',
      BIND_HOST: '127.0.0.1',
      PORT: '3000',
      NODE_ENV: 'test',
    };
    await next();
  });
  app.route('/api/enroll', routes);
  return app;
}

afterEach(() => {
  invalidateR2ReleaseManifestCache();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
  if (prevEnvDir === undefined) delete process.env.IMCODES_NODE_EXE_DIR;
  else process.env.IMCODES_NODE_EXE_DIR = prevEnvDir;
});

describe('daemon-runtime manifest size limit', () => {
  it('accepts >4 MiB valid manifests in local and external-only modes and serves HTTP 200', async () => {
    const dir = makeTempDir('dr-manifest-gt4m-');
    process.env.IMCODES_NODE_EXE_DIR = dir;
    const version = '2026.12.11498';
    const archiveBytes = Buffer.from('fake-win32-runtime-zip-bytes', 'utf8');
    const manifestBytes = buildOversizedValidManifestBytes(version, archiveBytes, 5 * 1024 * 1024);
    const manifestSha = sha256(manifestBytes);

    const runtimeDir = join(dir, 'daemon-runtime');
    mkdirSync(runtimeDir, { recursive: true });
    writeFileSync(join(runtimeDir, 'daemon-runtime-win32-x64.manifest.json'), manifestBytes);
    writeReleaseMetadata(dir, version, archiveBytes);

    // 1. External-only mode (archive absent on disk, release metadata matches):
    // manifest is served from disk bytes, while archive returns externalOnly: true.
    const extManifest = await openDaemonRuntimeArtifact(dir, 'win32-x64', true);
    expect(extManifest.status).toBe('ok');
    if (extManifest.status === 'ok') {
      expect(extManifest.externalOnly).toBeUndefined();
      expect(extManifest.bytes?.equals(manifestBytes)).toBe(true);
      expect(extManifest.sizeBytes).toBe(manifestBytes.length);
      expect(extManifest.sha256).toBe(manifestSha);
      await extManifest.close();
    }
    const extArchive = await openDaemonRuntimeArtifact(dir, 'win32-x64', false);
    expect(extArchive.status).toBe('ok');
    if (extArchive.status === 'ok') {
      expect(extArchive.externalOnly).toBe(true);
      expect(extArchive.sizeBytes).toBe(archiveBytes.length);
      expect(extArchive.sha256).toBe(sha256(archiveBytes));
      await extArchive.close();
    }

    // 2. Local archive present mode + HTTP route 200
    writeFileSync(join(runtimeDir, 'daemon-runtime-win32-x64.zip'), archiveBytes);
    const localManifest = await openDaemonRuntimeArtifact(dir, 'win32-x64', true);
    expect(localManifest.status).toBe('ok');
    if (localManifest.status === 'ok') {
      expect(localManifest.externalOnly).toBeUndefined();
      expect(localManifest.sizeBytes).toBe(manifestBytes.length);
      expect(localManifest.sha256).toBe(manifestSha);
      await localManifest.close();
    }
    const localArchive = await openDaemonRuntimeArtifact(dir, 'win32-x64', false);
    expect(localArchive.status).toBe('ok');
    if (localArchive.status === 'ok') {
      expect(localArchive.externalOnly).toBeUndefined();
      expect(localArchive.sizeBytes).toBe(archiveBytes.length);
      await localArchive.close();
    }

    const token = 'win-full-token';
    const app = makeEnrollApp(token);
    const res = await app.request(
      `/api/enroll/v2/node-artifact?serverId=srv-win&os=win&arch=x64&asset=${CONTROLLED_NODE_ARTIFACT_ASSETS.DAEMON_RUNTIME_MANIFEST}`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.SHA256)).toBe(manifestSha);
    expect(res.headers.get(CONTROLLED_NODE_ARTIFACT_HEADERS.SIZE_BYTES)).toBe(String(manifestBytes.length));
    expect(Buffer.from(await res.arrayBuffer()).equals(manifestBytes)).toBe(true);
  });

  it('rejects manifests exceeding DAEMON_RUNTIME_MANIFEST_MAX_BYTES, 0-byte files, and symlinks fail-closed', async () => {
    expect(DAEMON_RUNTIME_MANIFEST_MAX_BYTES).toBe(32 * 1024 * 1024);

    // Oversized (> 32 MiB) using sparse truncate for instant execution.
    const oversizedDir = makeTempDir('dr-manifest-oversized-');
    const oversizedRuntime = join(oversizedDir, 'daemon-runtime');
    mkdirSync(oversizedRuntime, { recursive: true });
    const oversizedPath = join(oversizedRuntime, 'daemon-runtime-win32-x64.manifest.json');
    writeFileSync(oversizedPath, '');
    truncateSync(oversizedPath, DAEMON_RUNTIME_MANIFEST_MAX_BYTES + 1);
    expect(await openDaemonRuntimeArtifact(oversizedDir, 'win32-x64', true)).toEqual({
      status: 'invalid',
      reason: 'invalid_file_stat',
    });

    // 0-byte manifest
    const emptyDir = makeTempDir('dr-manifest-empty-');
    const emptyRuntime = join(emptyDir, 'daemon-runtime');
    mkdirSync(emptyRuntime, { recursive: true });
    writeFileSync(join(emptyRuntime, 'daemon-runtime-win32-x64.manifest.json'), '');
    expect(await openDaemonRuntimeArtifact(emptyDir, 'win32-x64', true)).toEqual({
      status: 'invalid',
      reason: 'invalid_file_stat',
    });

    // Symlink manifest
    const symDir = makeTempDir('dr-manifest-symlink-');
    const symRuntime = join(symDir, 'daemon-runtime');
    mkdirSync(symRuntime, { recursive: true });
    const realFile = join(symDir, 'real.manifest.json');
    writeFileSync(realFile, '{}');
    symlinkSync(realFile, join(symRuntime, 'daemon-runtime-win32-x64.manifest.json'));
    expect(await openDaemonRuntimeArtifact(symDir, 'win32-x64', true)).toEqual({
      status: 'invalid',
      reason: 'invalid_file_stat',
    });
  });
});
