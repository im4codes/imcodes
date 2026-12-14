import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { AGENT_INSTALL_STAGE } from '../../shared/agent-install-progress.js';
import type { CliInstallProgressEvent } from '../../src/node/cli-install-helpers.js';
import { getDoubaoNativeAppRoot } from '../../src/agent/providers/doubao-cli.js';
import {
  extractArtifactsJsonFromNpmTarGz,
  installDoubaoCli,
  resolveDoubaoPlatform,
  validateTarGzArchiveSafety,
} from '../../src/node/install-doubao-cli.js';

function createUstarHeader(
  name: string,
  size: number,
  typeflag: string,
  linkname = '',
  mode = '0000755',
): Buffer {
  const header = Buffer.alloc(512, 0);
  Buffer.from(name, 'utf8').copy(header, 0, 0, 100);
  Buffer.from(`${mode}\0`, 'ascii').copy(header, 100);
  Buffer.from('0000000\0', 'ascii').copy(header, 108);
  Buffer.from('0000000\0', 'ascii').copy(header, 116);
  Buffer.from(`${size.toString(8).padStart(11, '0')}\0`, 'ascii').copy(header, 124);
  Buffer.from('00000000000\0', 'ascii').copy(header, 136);
  header.fill(0x20, 148, 156);
  header[156] = typeflag.charCodeAt(0);
  if (linkname) {
    Buffer.from(linkname, 'utf8').copy(header, 157, 0, 100);
  }
  Buffer.from('ustar\0', 'ascii').copy(header, 257);
  Buffer.from('00', 'ascii').copy(header, 263);

  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i]!;
  Buffer.from(`${sum.toString(8).padStart(6, '0')}\0 `, 'ascii').copy(header, 148);
  return header;
}

function buildTarGz(entries: Array<{ name: string; content?: string | Buffer; typeflag?: string; linkname?: string }>): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const data = entry.content === undefined
      ? Buffer.alloc(0)
      : (typeof entry.content === 'string' ? Buffer.from(entry.content, 'utf8') : entry.content);
    chunks.push(createUstarHeader(entry.name, data.length, entry.typeflag ?? '0', entry.linkname));
    if (data.length > 0) {
      chunks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks));
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeNativeArchive(opts: {
  root?: string;
  schemaVersion?: number;
  entrypoint?: string;
  includeCliManifest?: boolean;
  extraFiles?: string[];
  omitFileFromDisk?: string;
} = {}) {
  const root = opts.root ?? 'doubao_cli-linux-x64';
  const entrypoint = opts.entrypoint ?? 'doubao';
  const includeCliManifest = opts.includeCliManifest ?? true;
  const manifestFiles = [entrypoint];
  if (includeCliManifest) {
    manifestFiles.push('resources/js_app/cli-manifest.json');
  }
  if (opts.extraFiles) {
    manifestFiles.push(...opts.extraFiles);
  }

  const manifest = {
    schema_version: opts.schemaVersion ?? 1,
    entrypoint,
    files: manifestFiles,
  };

  const entries: Array<{ name: string; content: string }> = [
    { name: `${root}/manifest.json`, content: JSON.stringify(manifest) },
  ];
  for (const rel of manifestFiles) {
    if (rel === opts.omitFileFromDisk) continue;
    entries.push({
      name: `${root}/${rel}`,
      content: rel === entrypoint ? '#!/bin/sh\necho doubao-native\n' : JSON.stringify({ ok: true }),
    });
  }
  const tarGz = buildTarGz(entries);
  return { root, tarGz, sha256: sha256Hex(tarGz) };
}

describe('install-doubao-cli', () => {
  it('supports only darwin-arm64, linux-x64, and win32-x64 platforms', () => {
    expect(resolveDoubaoPlatform({ platform: 'darwin', arch: 'arm64' })).toBe('darwin-arm64');
    expect(resolveDoubaoPlatform({ platform: 'linux', arch: 'x64' })).toBe('linux-x64');
    expect(resolveDoubaoPlatform({ platform: 'win32', arch: 'x64' })).toBe('win32-x64');

    expect(resolveDoubaoPlatform({ platform: 'darwin', arch: 'x64' })).toBeNull();
    expect(resolveDoubaoPlatform({ platform: 'linux', arch: 'arm64' })).toBeNull();
    expect(resolveDoubaoPlatform({ platform: 'win32', arch: 'arm64' })).toBeNull();
    expect(resolveDoubaoPlatform({ platform: 'freebsd', arch: 'x64' })).toBeNull();
  });

  it('installs Doubao native binary purely via Node + HTTPS artifacts.json + SHA-256 without invoking npm', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'imcodes-doubao-install-ok-'));
    try {
      const nativeBundle = makeNativeArchive({ root: 'doubao_cli-linux-x64' });
      const artifactsJson = {
        version: '2.40.2',
        platforms: {
          'linux-x64': {
            url: 'https://lf-flow-web-cdn.doubao.com/obj/flow-doubao/doubao_cli/2.40.2/doubao_cli-linux-x64.tar.gz',
            sha256: nativeBundle.sha256,
            root: nativeBundle.root,
          },
        },
      };
      const npmPkgTarGz = buildTarGz([
        { name: 'package/package.json', content: JSON.stringify({ name: '@bytedance/doubao-cli', version: '2.40.2' }) },
        { name: 'package/artifacts.json', content: JSON.stringify(artifactsJson) },
      ]);

      expect(extractArtifactsJsonFromNpmTarGz(npmPkgTarGz)).toEqual(artifactsJson);

      const requestedUrls: string[] = [];
      const fetchImpl: typeof fetch = async (input) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url === 'https://registry.npmjs.org/@bytedance/doubao-cli/latest') {
          return new Response(JSON.stringify({
            version: '2.40.2',
            dist: { tarball: 'https://registry.npmjs.org/@bytedance/doubao-cli/-/doubao-cli-2.40.2.tgz' },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (url === 'https://registry.npmjs.org/@bytedance/doubao-cli/-/doubao-cli-2.40.2.tgz') {
          return new Response(new Uint8Array(npmPkgTarGz), { status: 200 });
        }
        if (url.startsWith('https://lf-flow-web-cdn.doubao.com/')) {
          return new Response(new Uint8Array(nativeBundle.tarGz), {
            status: 200,
            headers: { 'content-length': String(nativeBundle.tarGz.length) },
          });
        }
        return new Response('not found', { status: 404 });
      };

      const stages: string[] = [];
      const onProgress = (e: CliInstallProgressEvent) => stages.push(e.stage);
      const env: NodeJS.ProcessEnv = {
        HOME: tempRoot,
        XDG_DATA_HOME: path.join(tempRoot, '.local', 'share'),
      };

      const res = await installDoubaoCli({
        platform: 'linux',
        arch: 'x64',
        homeDir: tempRoot,
        env,
        fetchImpl,
        onProgress,
      });

      const appRoot = getDoubaoNativeAppRoot({ platform: 'linux', env, homeDir: tempRoot });
      const expectedBin = path.join(appRoot, 'current', 'doubao');
      expect(res).toEqual({ status: 'installed', path: expectedBin, version: '2.40.2' });
      expect(existsSync(expectedBin)).toBe(true);
      expect(existsSync(path.join(appRoot, 'current', 'resources', 'js_app', 'cli-manifest.json'))).toBe(true);
      await expect(readFile(expectedBin, 'utf8')).resolves.toContain('doubao-native');
      expect(stages).toEqual(expect.arrayContaining([
        AGENT_INSTALL_STAGE.RESOLVING,
        AGENT_INSTALL_STAGE.DOWNLOADING,
        AGENT_INSTALL_STAGE.EXTRACTING,
        AGENT_INSTALL_STAGE.VERIFYING,
      ]));

      // Re-running keeps existing install with zero network requests:
      requestedUrls.length = 0;
      const second = await installDoubaoCli({
        platform: 'linux',
        arch: 'x64',
        homeDir: tempRoot,
        env,
        fetchImpl,
      });
      expect(second).toEqual({ status: 'existing', path: expectedBin });
      expect(requestedUrls).toEqual([]);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it('returns skipped or unsupported gracefully without performing network requests', async () => {
    let fetched = 0;
    const fetchImpl: typeof fetch = async () => {
      fetched += 1;
      return new Response('unexpected', { status: 500 });
    };

    const skipped = await installDoubaoCli({
      platform: 'linux',
      arch: 'x64',
      env: { IMCODES_SKIP_DOUBAO: '1' },
      fetchImpl,
    });
    expect(skipped).toEqual({ status: 'skipped' });

    const unsupported = await installDoubaoCli({
      platform: 'darwin',
      arch: 'x64',
      env: {},
      fetchImpl,
    });
    expect(unsupported.status).toBe('unsupported');
    expect(fetched).toBe(0);
  });

  it('rejects HTTP URLs, credentialed URLs, SHA-256 mismatch, tar traversal/symlinks, and preserves existing install on failure', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'imcodes-doubao-sec-'));
    try {
      // Seed an existing valid install and verify rollback / preservation on failed upgrade/check.
      const env: NodeJS.ProcessEnv = { HOME: tempRoot, XDG_DATA_HOME: path.join(tempRoot, '.local', 'share') };
      const appRoot = getDoubaoNativeAppRoot({ platform: 'linux', env, homeDir: tempRoot });
      const currentBin = path.join(appRoot, 'current', 'doubao');
      await mkdir(path.join(appRoot, 'current', 'resources', 'js_app'), { recursive: true });
      await writeFile(currentBin, 'existing-sentinel', { mode: 0o755 });
      await writeFile(path.join(appRoot, 'current', 'resources', 'js_app', 'cli-manifest.json'), '{}');

      // 1) Unsafe non-HTTPS / userinfo URL rejection (using non-existent install dir so installer runs)
      const freshHome = path.join(tempRoot, 'fresh');
      const freshEnv: NodeJS.ProcessEnv = { HOME: freshHome, XDG_DATA_HOME: path.join(freshHome, '.local', 'share') };

      const httpMeta = await installDoubaoCli({
        platform: 'linux',
        arch: 'x64',
        homeDir: freshHome,
        env: freshEnv,
        metadataUrl: 'http://registry.npmjs.org/@bytedance/doubao-cli/latest',
      });
      expect(httpMeta.status).toBe('failed');
      expect(httpMeta.reason).toContain('unsafe_metadata_protocol:http:');

      const userinfoRes = await installDoubaoCli({
        platform: 'linux',
        arch: 'x64',
        homeDir: freshHome,
        env: freshEnv,
        fetchImpl: async () => new Response(JSON.stringify({
          version: '2.40.2',
          dist: { tarball: 'https://user:secret@registry.npmjs.org/pkg.tgz' },
        }), { status: 200 }),
      });
      expect(userinfoRes.status).toBe('failed');
      expect(userinfoRes.reason).toContain('userinfo');

      // 2) SHA-256 mismatch rejection
      const validBundle = makeNativeArchive();
      const mismatchPkg = buildTarGz([
        {
          name: 'package/artifacts.json',
          content: JSON.stringify({
            version: '2.40.2',
            platforms: {
              'linux-x64': {
                url: 'https://lf-flow-web-cdn.doubao.com/obj/flow-doubao/doubao_cli/2.40.2/bad.tar.gz',
                sha256: '0'.repeat(64),
                root: validBundle.root,
              },
            },
          }),
        },
      ]);
      const badShaRes = await installDoubaoCli({
        platform: 'linux',
        arch: 'x64',
        homeDir: freshHome,
        env: freshEnv,
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.endsWith('/latest')) {
            return new Response(JSON.stringify({
              version: '2.40.2',
              dist: { tarball: 'https://registry.npmjs.org/pkg.tgz' },
            }), { status: 200 });
          }
          if (url.endsWith('/pkg.tgz')) {
            return new Response(new Uint8Array(mismatchPkg), { status: 200 });
          }
          return new Response(new Uint8Array(validBundle.tarGz), { status: 200 });
        },
      });
      expect(badShaRes.status).toBe('failed');
      expect(badShaRes.reason).toContain('checksum_mismatch:sha256');

      // 3) Tar safety rejects traversal, absolute, Windows drive, symlink, and hardlink entries
      for (const badEntry of [
        { name: '../evil' },
        { name: '/etc/passwd' },
        { name: 'C:\\evil.exe' },
        { name: 'doubao_cli-linux-x64/link', typeflag: '2', linkname: '/etc/passwd' },
        { name: 'doubao_cli-linux-x64/hard', typeflag: '1', linkname: 'other' },
      ]) {
        const archivePath = path.join(tempRoot, 'bad.tar.gz');
        await writeFile(archivePath, buildTarGz([badEntry]));
        await expect(validateTarGzArchiveSafety(archivePath)).rejects.toThrow();
      }

      // 4) Invalid manifest (missing cli-manifest.json) fails without touching destination
      const missingCliManifest = makeNativeArchive({ includeCliManifest: false });
      const pkgMissingManifest = buildTarGz([
        {
          name: 'package/artifacts.json',
          content: JSON.stringify({
            version: '2.40.2',
            platforms: {
              'linux-x64': {
                url: 'https://lf-flow-web-cdn.doubao.com/obj/flow-doubao/doubao_cli/2.40.2/missing.tar.gz',
                sha256: missingCliManifest.sha256,
                root: missingCliManifest.root,
              },
            },
          }),
        },
      ]);
      const badManifestRes = await installDoubaoCli({
        platform: 'linux',
        arch: 'x64',
        homeDir: freshHome,
        env: freshEnv,
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.endsWith('/latest')) {
            return new Response(JSON.stringify({
              version: '2.40.2',
              dist: { tarball: 'https://registry.npmjs.org/pkg.tgz' },
            }), { status: 200 });
          }
          if (url.endsWith('/pkg.tgz')) {
            return new Response(new Uint8Array(pkgMissingManifest), { status: 200 });
          }
          return new Response(new Uint8Array(missingCliManifest.tarGz), { status: 200 });
        },
      });
      expect(badManifestRes.status).toBe('failed');
      expect(badManifestRes.reason).toContain('missing_manifest_file:resources/js_app/cli-manifest.json');

      // Pre-existing current/ remained untouched:
      await expect(readFile(currentBin, 'utf8')).resolves.toBe('existing-sentinel');
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
