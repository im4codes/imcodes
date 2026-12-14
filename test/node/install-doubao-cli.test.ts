import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename as fsRename, rm, writeFile } from 'node:fs/promises';
import { renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as zlib from 'node:zlib';
import { deflateRawSync, gzipSync } from 'node:zlib';
import { AGENT_INSTALL_STAGE } from '../../shared/agent-install-progress.js';
import type { CliInstallProgressEvent } from '../../src/node/cli-install-helpers.js';
import { getDoubaoNativeAppRoot } from '../../src/agent/providers/doubao-cli.js';
import {
  detectDoubaoArchiveFormat,
  extractArtifactsJsonFromNpmTarGz,
  installDoubaoCli,
  resolveDoubaoPlatform,
  validateTarGzArchiveSafety,
  validateZipArchiveSafety,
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

function crc32(buf: Buffer): number {
  const native = (zlib as unknown as { crc32?: (b: Buffer) => number }).crc32;
  if (typeof native === 'function') return native(buf) >>> 0;
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

interface ZipSpecEntry {
  name: string;
  localName?: string;
  content?: string | Buffer;
  compress?: boolean;
  gpFlags?: number;
  versionMadeBy?: number;
  externalAttr?: number;
}

function buildZip(entries: ZipSpecEntry[]): Buffer {
  const localChunks: Buffer[] = [];
  const cdChunks: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const raw = entry.content === undefined
      ? Buffer.alloc(0)
      : (typeof entry.content === 'string' ? Buffer.from(entry.content, 'utf8') : entry.content);
    const useDeflate = entry.compress ?? (raw.length > 0 && !entry.name.endsWith('/'));
    const compressed = useDeflate ? deflateRawSync(raw) : raw;
    const method = useDeflate ? 8 : 0;
    const flags = (entry.gpFlags ?? 0) | 0x0800; // UTF-8
    const crc = crc32(raw);

    const cdNameBuf = Buffer.from(entry.name, 'utf8');
    const lfhNameBuf = Buffer.from(entry.localName ?? entry.name, 'utf8');

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(lfhNameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(entry.versionMadeBy ?? ((3 << 8) | 20), 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(cdNameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(entry.externalAttr ?? ((0o100755 << 16) >>> 0), 38);
    cd.writeUInt32LE(offset, 42);

    localChunks.push(lfh, lfhNameBuf, compressed);
    cdChunks.push(cd, cdNameBuf);
    offset += lfh.length + lfhNameBuf.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, cdBuf, eocd]);
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeNativeArchive(opts: {
  format?: 'tar.gz' | 'zip';
  root?: string;
  schemaVersion?: number;
  entrypoint?: string;
  includeCliManifest?: boolean;
  extraFiles?: string[];
  omitFileFromDisk?: string;
  binaryText?: string;
} = {}) {
  const format = opts.format ?? 'tar.gz';
  const root = opts.root ?? (format === 'zip' ? 'doubao_cli-win32-x64' : 'doubao_cli-linux-x64');
  const entrypoint = opts.entrypoint ?? (format === 'zip' ? 'doubao.exe' : 'doubao');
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
      content: rel === entrypoint ? (opts.binaryText ?? '#!/bin/sh\necho doubao-native\n') : JSON.stringify({ ok: true }),
    });
  }
  const buf = format === 'zip'
    ? buildZip(entries.map((e, i) => ({ name: e.name, content: e.content, compress: i % 2 === 0 })))
    : buildTarGz(entries);
  return { root, buf, sha256: sha256Hex(buf) };
}

function makeRegistryFetch(opts: {
  version: string;
  platformKey: 'darwin-arm64' | 'linux-x64' | 'win32-x64';
  cdnUrl: string;
  sha256: string;
  root: string;
  archiveBuf: Buffer;
  requestedUrls?: string[];
}): typeof fetch {
  const npmPkgTarGz = buildTarGz([
    { name: 'package/package.json', content: JSON.stringify({ name: '@bytedance/doubao-cli', version: opts.version }) },
    {
      name: 'package/artifacts.json',
      content: JSON.stringify({
        version: opts.version,
        platforms: {
          [opts.platformKey]: {
            url: opts.cdnUrl,
            sha256: opts.sha256,
            root: opts.root,
          },
        },
      }),
    },
  ]);

  return async (input) => {
    const url = String(input);
    opts.requestedUrls?.push(url);
    if (url === 'https://registry.npmjs.org/@bytedance/doubao-cli/latest') {
      return new Response(JSON.stringify({
        version: opts.version,
        dist: { tarball: `https://registry.npmjs.org/@bytedance/doubao-cli/-/doubao-cli-${opts.version}.tgz` },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.startsWith('https://registry.npmjs.org/@bytedance/doubao-cli/-/')) {
      return new Response(new Uint8Array(npmPkgTarGz), { status: 200 });
    }
    if (url === opts.cdnUrl) {
      return new Response(new Uint8Array(opts.archiveBuf), {
        status: 200,
        headers: { 'content-length': String(opts.archiveBuf.length) },
      });
    }
    return new Response('not found', { status: 404 });
  };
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

  it('installs Doubao POSIX tar.gz natively via Node + HTTPS artifacts.json + SHA-256 without invoking npm', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'imcodes-doubao-install-ok-'));
    try {
      const nativeBundle = makeNativeArchive({ format: 'tar.gz', root: 'doubao_cli-linux-x64' });
      const requestedUrls: string[] = [];
      const cdnUrl = 'https://lf-flow-web-cdn.doubao.com/obj/flow-doubao/doubao_cli/2.40.2/doubao_cli-linux-x64.tar.gz';
      const npmPkgTarGz = buildTarGz([
        { name: 'package/artifacts.json', content: JSON.stringify({ version: '2.40.2', platforms: {} }) },
      ]);
      expect(extractArtifactsJsonFromNpmTarGz(npmPkgTarGz).version).toBe('2.40.2');

      const fetchImpl = makeRegistryFetch({
        version: '2.40.2',
        platformKey: 'linux-x64',
        cdnUrl,
        sha256: nativeBundle.sha256,
        root: nativeBundle.root,
        archiveBuf: nativeBundle.buf,
        requestedUrls,
      });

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

  it('installs Windows x64 official signed ZIP bytes without mocking extraction, and rejects malformed ZIP formats', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'imcodes-doubao-win-zip-'));
    try {
      const localAppData = path.join(tempRoot, 'AppData', 'Local');
      const env: NodeJS.ProcessEnv = {
        USERPROFILE: tempRoot,
        HOME: tempRoot,
        LOCALAPPDATA: localAppData,
      };
      const winZipBundle = makeNativeArchive({
        format: 'zip',
        root: 'doubao_cli-win32-x64',
        entrypoint: 'doubao.exe',
        binaryText: 'MZ-win-x64-doubao-2.40.2',
      });
      const cdnUrl = 'https://lf-flow-web-cdn.doubao.com/obj/flow-doubao/doubao_cli/2.40.2/doubao-cli-2.40.2-win-x64-signed.zip';
      const fetchImpl = makeRegistryFetch({
        version: '2.40.2',
        platformKey: 'win32-x64',
        cdnUrl,
        sha256: winZipBundle.sha256,
        root: winZipBundle.root,
        archiveBuf: winZipBundle.buf,
      });

      const res = await installDoubaoCli({
        platform: 'win32',
        arch: 'x64',
        homeDir: tempRoot,
        env,
        fetchImpl,
      });
      const appRoot = getDoubaoNativeAppRoot({ platform: 'win32', env, homeDir: tempRoot });
      const expectedExe = path.join(appRoot, 'current', 'doubao.exe');
      expect(res).toEqual({ status: 'installed', path: expectedExe, version: '2.40.2' });
      await expect(readFile(expectedExe, 'utf8')).resolves.toBe('MZ-win-x64-doubao-2.40.2');
      expect(existsSync(path.join(appRoot, 'current', 'resources', 'js_app', 'cli-manifest.json'))).toBe(true);

      // ZIP format / magic mismatch when URL says `.zip` but payload is gzip:
      const badMagicPath = path.join(tempRoot, 'fake.zip');
      await writeFile(badMagicPath, buildTarGz([{ name: 'doubao_cli-win32-x64/doubao.exe', content: 'x' }]));
      expect(() => detectDoubaoArchiveFormat(badMagicPath, cdnUrl)).toThrow('invalid_zip_magic');

      // ZIP safety rejects traversal (Central Dir + Local File Header), outside-root, encrypted, unix symlink, and NTFS reparse point:
      for (const [label, badZip, expectedErr] of [
        ['cd traversal', buildZip([{ name: '../evil.exe', content: 'x' }]), 'unsafe_tar_entry_path'],
        ['lfh disguised traversal', buildZip([{ name: 'doubao_cli-win32-x64/ok.exe', localName: '../evil.exe', content: 'x' }]), 'unsafe_tar_entry_path'],
        ['outside expected root', buildZip([{ name: 'other_root/doubao.exe', content: 'x' }]), 'unsafe_archive_outside_root'],
        ['encrypted entry', buildZip([{ name: 'doubao_cli-win32-x64/doubao.exe', content: 'x', gpFlags: 0x0001 }]), 'unsafe_encrypted_zip_entry'],
        ['unix symlink', buildZip([{ name: 'doubao_cli-win32-x64/link', content: '/etc/passwd', externalAttr: (0o120777 << 16) >>> 0 }]), 'unsafe_zip_symlink'],
        ['ntfs reparse point', buildZip([{ name: 'doubao_cli-win32-x64/reparse', content: 'x', versionMadeBy: (10 << 8) | 20, externalAttr: 0x0400 }]), 'unsafe_zip_reparse_point'],
      ] as const) {
        const zipPath = path.join(tempRoot, `${label.replace(/\s+/g, '-')}.zip`);
        await writeFile(zipPath, badZip);
        expect(() => validateZipArchiveSafety(zipPath, undefined, 'doubao_cli-win32-x64'), label).toThrow(expectedErr);
      }

      // Corrupted/insecure ZIP failure against a broken existing current/ inside SAME appRoot must preserve existing binary!
      await rm(path.join(appRoot, 'current', 'resources', 'js_app', 'cli-manifest.json'));
      await writeFile(expectedExe, 'existing-win-sentinel');
      const symlinkZip = buildZip([
        { name: 'doubao_cli-win32-x64/manifest.json', content: JSON.stringify({ schema_version: 1, entrypoint: 'doubao.exe', files: ['doubao.exe', 'resources/js_app/cli-manifest.json'] }) },
        { name: 'doubao_cli-win32-x64/doubao.exe', content: 'new-bad' },
        { name: 'doubao_cli-win32-x64/resources/js_app/cli-manifest.json', content: '{}' },
        { name: 'doubao_cli-win32-x64/evil-link', content: '/etc/passwd', externalAttr: (0o120777 << 16) >>> 0 },
      ]);
      const failWin = await installDoubaoCli({
        platform: 'win32',
        arch: 'x64',
        homeDir: tempRoot,
        env,
        fetchImpl: makeRegistryFetch({
          version: '2.40.3',
          platformKey: 'win32-x64',
          cdnUrl: 'https://lf-flow-web-cdn.doubao.com/obj/flow-doubao/doubao_cli/2.40.3/doubao-win-x64.zip',
          sha256: sha256Hex(symlinkZip),
          root: 'doubao_cli-win32-x64',
          archiveBuf: symlinkZip,
        }),
      });
      expect(failWin.status).toBe('failed');
      expect(failWin.reason).toContain('unsafe_zip_symlink');
      await expect(readFile(expectedExe, 'utf8')).resolves.toBe('existing-win-sentinel');
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it('handles same-appRoot replacement, rolls back original current on swap failure, and keeps success when post-commit cleanup throws', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'imcodes-doubao-swap-'));
    try {
      const env: NodeJS.ProcessEnv = { HOME: tempRoot, XDG_DATA_HOME: path.join(tempRoot, '.local', 'share') };
      const appRoot = getDoubaoNativeAppRoot({ platform: 'linux', env, homeDir: tempRoot });
      const currentDir = path.join(appRoot, 'current');
      const currentBin = path.join(currentDir, 'doubao');
      const oldMarker = path.join(currentDir, 'old-marker.txt');

      const seedBrokenOldInstall = async (markerText: string) => {
        await rm(currentDir, { recursive: true, force: true });
        await mkdir(currentDir, { recursive: true });
        // Missing resources/js_app/cli-manifest.json triggers real replacement rather than existing short-circuit.
        await writeFile(currentBin, markerText, { mode: 0o755 });
        await writeFile(oldMarker, markerText);
      };

      const v2 = makeNativeArchive({
        format: 'tar.gz',
        root: 'doubao_cli-linux-x64',
        binaryText: '#!/bin/sh\necho doubao-v2\n',
      });
      const fetchV2 = makeRegistryFetch({
        version: '2.40.5',
        platformKey: 'linux-x64',
        cdnUrl: 'https://lf-flow-web-cdn.doubao.com/obj/flow-doubao/doubao_cli/2.40.5/doubao.tar.gz',
        sha256: v2.sha256,
        root: v2.root,
        archiveBuf: v2.buf,
      });

      // 1) Injected failure on the SECOND rename (`payloadDir -> currentDir`) rolls back original `current/` byte-for-byte:
      await seedBrokenOldInstall('old-v1-before-rollback');
      let renameCall = 0;
      const rollbackRes = await installDoubaoCli({
        platform: 'linux',
        arch: 'x64',
        homeDir: tempRoot,
        env,
        fetchImpl: fetchV2,
        fsOps: {
          renameSync: ((src, dst) => {
            renameCall += 1;
            if (renameCall === 2) {
              throw new Error('EXDEV_INJECTED_SWAP_FAILURE');
            }
            renameSync(src, dst);
          }) as typeof renameSync,
        },
      });
      expect(rollbackRes.status).toBe('failed');
      expect(rollbackRes.reason).toContain('EXDEV_INJECTED_SWAP_FAILURE');
      await expect(readFile(currentBin, 'utf8')).resolves.toBe('old-v1-before-rollback');
      await expect(readFile(oldMarker, 'utf8')).resolves.toBe('old-v1-before-rollback');

      // 2) Real same-appRoot replacement succeeds even if post-commit backup/staging rmSync fails (EBUSY):
      await seedBrokenOldInstall('old-v1-replaced');
      const warn = vi.fn();
      const postCleanupRes = await installDoubaoCli({
        platform: 'linux',
        arch: 'x64',
        homeDir: tempRoot,
        env,
        fetchImpl: fetchV2,
        logger: { warn },
        fsOps: {
          rmSync: ((target, options) => {
            const t = String(target);
            if (t.includes('.backup-current-') || t.includes('.tmp-install-')) {
              throw new Error(`EBUSY_CLEANUP:${path.basename(t)}`);
            }
            rmSync(target, options);
          }) as typeof rmSync,
        },
      });
      expect(postCleanupRes).toEqual({
        status: 'installed',
        path: currentBin,
        version: '2.40.5',
      });
      await expect(readFile(currentBin, 'utf8')).resolves.toContain('doubao-v2');
      expect(existsSync(oldMarker)).toBe(false);
      expect(existsSync(path.join(currentDir, 'resources', 'js_app', 'cli-manifest.json'))).toBe(true);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('EBUSY_CLEANUP'));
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

  it('rejects HTTP URLs, userinfo URLs, SHA-256 mismatch, tar escapes, and invalid manifests while preserving the SAME appRoot current/', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'imcodes-doubao-sec-'));
    try {
      const env: NodeJS.ProcessEnv = { HOME: tempRoot, XDG_DATA_HOME: path.join(tempRoot, '.local', 'share') };
      const appRoot = getDoubaoNativeAppRoot({ platform: 'linux', env, homeDir: tempRoot });
      const currentBin = path.join(appRoot, 'current', 'doubao');
      // Missing cli-manifest.json so installDoubaoCli actually runs against THIS exact appRoot rather than short-circuiting.
      await mkdir(path.join(appRoot, 'current'), { recursive: true });
      await writeFile(currentBin, 'existing-sentinel', { mode: 0o755 });

      const httpMeta = await installDoubaoCli({
        platform: 'linux',
        arch: 'x64',
        homeDir: tempRoot,
        env,
        metadataUrl: 'http://registry.npmjs.org/@bytedance/doubao-cli/latest',
      });
      expect(httpMeta.status).toBe('failed');
      expect(httpMeta.reason).toContain('unsafe_metadata_protocol:http:');

      const userinfoRes = await installDoubaoCli({
        platform: 'linux',
        arch: 'x64',
        homeDir: tempRoot,
        env,
        fetchImpl: async () => new Response(JSON.stringify({
          version: '2.40.2',
          dist: { tarball: 'https://user:secret@registry.npmjs.org/pkg.tgz' },
        }), { status: 200 }),
      });
      expect(userinfoRes.status).toBe('failed');
      expect(userinfoRes.reason).toContain('userinfo');

      // SHA-256 mismatch against same appRoot
      const validBundle = makeNativeArchive({ format: 'tar.gz' });
      const badShaRes = await installDoubaoCli({
        platform: 'linux',
        arch: 'x64',
        homeDir: tempRoot,
        env,
        fetchImpl: makeRegistryFetch({
          version: '2.40.2',
          platformKey: 'linux-x64',
          cdnUrl: 'https://lf-flow-web-cdn.doubao.com/obj/flow-doubao/doubao_cli/2.40.2/bad.tar.gz',
          sha256: '0'.repeat(64),
          root: validBundle.root,
          archiveBuf: validBundle.buf,
        }),
      });
      expect(badShaRes.status).toBe('failed');
      expect(badShaRes.reason).toContain('checksum_mismatch:sha256');

      // Tar safety rejects traversal, outside-root, absolute, Windows drive, symlink, and hardlink entries
      for (const badEntry of [
        { name: '../evil' },
        { name: 'outside_root/evil' },
        { name: '/etc/passwd' },
        { name: 'C:\\evil.exe' },
        { name: 'doubao_cli-linux-x64/link', typeflag: '2', linkname: '/etc/passwd' },
        { name: 'doubao_cli-linux-x64/hard', typeflag: '1', linkname: 'other' },
      ]) {
        const archivePath = path.join(tempRoot, 'bad.tar.gz');
        await writeFile(archivePath, buildTarGz([badEntry]));
        await expect(validateTarGzArchiveSafety(archivePath, undefined, 'doubao_cli-linux-x64')).rejects.toThrow();
      }

      // Invalid manifest (missing cli-manifest.json) against same appRoot
      const missingCliManifest = makeNativeArchive({ format: 'tar.gz', includeCliManifest: false });
      const badManifestRes = await installDoubaoCli({
        platform: 'linux',
        arch: 'x64',
        homeDir: tempRoot,
        env,
        fetchImpl: makeRegistryFetch({
          version: '2.40.2',
          platformKey: 'linux-x64',
          cdnUrl: 'https://lf-flow-web-cdn.doubao.com/obj/flow-doubao/doubao_cli/2.40.2/missing.tar.gz',
          sha256: missingCliManifest.sha256,
          root: missingCliManifest.root,
          archiveBuf: missingCliManifest.buf,
        }),
      });
      expect(badManifestRes.status).toBe('failed');
      expect(badManifestRes.reason).toContain('missing_manifest_file:resources/js_app/cli-manifest.json');

      // Exact same appRoot's current/ remained completely untouched across all failures:
      await expect(readFile(currentBin, 'utf8')).resolves.toBe('existing-sentinel');
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});

// Keep static import unused guard happy when helper types expand
void fsRename;
