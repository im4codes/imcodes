import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as http from 'node:http';
import type * as https from 'node:https';
import type * as tls from 'node:tls';
import * as zlib from 'node:zlib';
import { deflateRawSync, gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AGENT_SKILLS_ACTION,
  AGENT_SKILLS_ERROR,
  AGENT_SKILLS_GITHUB_ARCHIVE_MIRROR_ENV,
  AGENT_SKILL_OP_PHASE,
} from '../../shared/agent-skills.js';
import { INSTALLER_MIRROR_NPM_REGISTRY } from '../../shared/installer-contract.js';
import {
  createProxyAwareFetch,
  resolveProxyUrlForTarget,
  type ProxyTransportHooks,
} from '../../src/node/cli-install-helpers.js';
import {
  createAgentSkillsCliRunner,
  createAgentSkillsRunner,
  listAgentSkills,
} from '../../src/daemon/agent-skills.js';
import {
  assertSafeRemoteHttpsUrl,
  buildGitHubArchiveCandidates,
  isFakeIpBenchmarkAddress,
  isForbiddenIpAddress,
  parseNativeAgentSkillSource,
  runAgentSkillsNative,
} from '../../src/daemon/agent-skills-native.js';

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'imcodes-native-skills-'));
  cleanup.push(dir);
  return dir;
}

interface TarInputEntry {
  name: string;
  content?: Buffer | string;
  typeflag?: string;
  linkname?: string;
  mode?: number;
}

function buildTarHeader(entry: TarInputEntry, dataLen: number): Buffer {
  const header = Buffer.alloc(512, 0);
  const nameBuf = Buffer.from(entry.name, 'utf8');
  nameBuf.copy(header, 0, 0, Math.min(nameBuf.length, 100));
  const mode = (entry.mode ?? (entry.typeflag === '5' ? 0o755 : 0o644)).toString(8).padStart(7, '0');
  Buffer.from(`${mode}\0`, 'ascii').copy(header, 100);
  Buffer.from('0000000\0', 'ascii').copy(header, 108);
  Buffer.from('0000000\0', 'ascii').copy(header, 116);
  Buffer.from(`${dataLen.toString(8).padStart(11, '0')}\0`, 'ascii').copy(header, 124);
  Buffer.from('00000000000\0', 'ascii').copy(header, 136);
  Buffer.from('        ', 'ascii').copy(header, 148);
  header[156] = (entry.typeflag ?? '0').charCodeAt(0);
  if (entry.linkname) {
    const linkBuf = Buffer.from(entry.linkname, 'utf8');
    linkBuf.copy(header, 157, 0, Math.min(linkBuf.length, 100));
  }
  Buffer.from('ustar\0', 'ascii').copy(header, 257);
  Buffer.from('00', 'ascii').copy(header, 263);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i]!;
  Buffer.from(`${sum.toString(8).padStart(6, '0')}\0 `, 'ascii').copy(header, 148);
  return header;
}

function buildTarGz(entries: readonly TarInputEntry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const typeflag = entry.typeflag ?? '0';
    const data = typeflag === '5' || typeflag === '1' || typeflag === '2'
      ? Buffer.alloc(0)
      : Buffer.isBuffer(entry.content)
        ? entry.content
        : Buffer.from(entry.content ?? '', 'utf8');
    if (entry.name.length > 99) {
      const suffix = ` path=${entry.name}\n`;
      const suffixBytes = Buffer.byteLength(suffix, 'utf8');
      let len = String(suffixBytes).length + suffixBytes;
      while (Buffer.byteLength(`${len}${suffix}`, 'utf8') !== len) {
        len = Buffer.byteLength(`${len}${suffix}`, 'utf8');
      }
      const finalRec = Buffer.from(`${len}${suffix}`, 'utf8');
      blocks.push(buildTarHeader({ name: 'PaxHeaders.0/file', typeflag: 'x' }, finalRec.length));
      blocks.push(finalRec);
      const paxPad = (512 - (finalRec.length % 512)) % 512;
      if (paxPad > 0) blocks.push(Buffer.alloc(paxPad, 0));
      blocks.push(buildTarHeader({ ...entry, name: entry.name.slice(0, 90) }, data.length));
    } else {
      blocks.push(buildTarHeader(entry, data.length));
    }
    if (data.length > 0) {
      blocks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

function crc32(buf: Buffer): number {
  const nativeCrc = (zlib as unknown as { crc32?: (data: Buffer) => number }).crc32;
  if (typeof nativeCrc === 'function') return nativeCrc(buf) >>> 0;
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipInputEntry {
  name: string;
  content?: Buffer | string;
  compress?: boolean;
  unixMode?: number;
  extAttr?: number;
  gpFlags?: number;
  declaredUncompressedSize?: number;
  lfhNameOverride?: string;
}

function buildZip(entries: readonly ZipInputEntry[]): Buffer {
  const localChunks: Buffer[] = [];
  const cdChunks: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const rawName = Buffer.from(entry.name, 'utf8');
    const lfhRawName = Buffer.from(entry.lfhNameOverride ?? entry.name, 'utf8');
    const isDir = entry.name.endsWith('/');
    const plain = isDir
      ? Buffer.alloc(0)
      : Buffer.isBuffer(entry.content)
        ? entry.content
        : Buffer.from(entry.content ?? '', 'utf8');
    const method = !isDir && entry.compress ? 8 : 0;
    const compressed = method === 8 ? deflateRawSync(plain) : plain;
    const crc = isDir ? 0 : crc32(plain);
    const gpFlags = (entry.gpFlags ?? 0) | 0x0800;
    const uncompressedSize = entry.declaredUncompressedSize ?? plain.length;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(gpFlags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(uncompressedSize, 22);
    lfh.writeUInt16LE(lfhRawName.length, 26);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4); // UNIX
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(gpFlags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(uncompressedSize, 24);
    cd.writeUInt16LE(rawName.length, 28);
    const unixMode = entry.unixMode ?? (isDir ? 0o040755 : 0o100644);
    const extAttr = entry.extAttr ?? ((unixMode << 16) >>> 0);
    cd.writeUInt32LE(extAttr >>> 0, 38);
    cd.writeUInt32LE(offset, 42);

    localChunks.push(lfh, lfhRawName, compressed);
    cdChunks.push(cd, rawName);
    offset += lfh.length + lfhRawName.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localChunks, cdBuf, eocd]);
}

function binaryResponse(buf: Buffer, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(new Uint8Array(buf), {
    status,
    headers: { 'content-type': 'application/octet-stream', ...extraHeaders },
  });
}

describe('agent-skills-native source parsing & SSRF guards', () => {
  it('parses GitHub shorthand, subpaths, tags, GitHub URLs, direct archives, and falls back only on unsupported remote repos', () => {
    expect(parseNativeAgentSkillSource('WeComTeam/wecom-cli')).toMatchObject({
      kind: 'github',
      owner: 'WeComTeam',
      repo: 'wecom-cli',
    });
    expect(parseNativeAgentSkillSource('anthropics/skills/skills/pdf@v1.2.3')).toMatchObject({
      kind: 'github',
      owner: 'anthropics',
      repo: 'skills',
      subpath: 'skills/pdf',
      ref: 'v1.2.3',
    });
    expect(parseNativeAgentSkillSource('https://github.com/owner/repo/tree/dev/skills/alpha')).toMatchObject({
      kind: 'github',
      owner: 'owner',
      repo: 'repo',
      ref: 'dev',
      subpath: 'skills/alpha',
    });
    expect(parseNativeAgentSkillSource('https://skills.example.test/releases/foo.tar.gz')).toMatchObject({
      kind: 'archive',
      format: 'tar.gz',
    });
    expect(parseNativeAgentSkillSource('https://skills.example.test/releases/foo.zip')).toMatchObject({
      kind: 'archive',
      format: 'zip',
    });
    expect(parseNativeAgentSkillSource('https://gitlab.com/org/skills-repo')).toEqual({ kind: 'unsupported' });
  });

  it('blocks SSRF targets: non-https, credentials, localhost, private IPv4/IPv6, CGNAT, and metadata IPs', () => {
    for (const bad of [
      'http://github.com/a/b.tar.gz',
      'file:///etc/passwd',
      'https://user:pass@github.com/a/b.tar.gz',
      'https://localhost/evil.tar.gz',
      'https://sub.localhost/evil.tar.gz',
      'https://127.0.0.1/evil.tar.gz',
      'https://10.0.0.1/evil.tar.gz',
      'https://172.16.0.1/evil.tar.gz',
      'https://192.168.1.5/evil.tar.gz',
      'https://100.100.100.200/evil.tar.gz',
      'https://169.254.169.254/latest/meta-data.zip',
      'https://metadata.google.internal/foo.tgz',
      'https://[::1]/evil.tar.gz',
      'https://[fd00:ec2::254]/evil.tar.gz',
      'https://[::ffff:127.0.0.1]/evil.tar.gz',
      'https://[::ffff:169.254.169.254]/evil.tar.gz',
      'https://0x7f000001/evil.tar.gz',
    ]) {
      expect(() => assertSafeRemoteHttpsUrl(bad), bad).toThrow();
      expect(parseNativeAgentSkillSource(bad).kind, bad).toBe('ssrf_blocked');
    }
    expect(isForbiddenIpAddress('8.8.8.8')).toBe(false);
    expect(isForbiddenIpAddress('2606:4700:4700::1111')).toBe(false);
  });

  it('builds codeload candidates in HEAD -> main -> master -> API fallback order and respects IMCODES_GITHUB_ARCHIVE_MIRROR', () => {
    const spec = parseNativeAgentSkillSource('owner/repo');
    expect(spec.kind).toBe('github');
    if (spec.kind !== 'github') return;

    expect(buildGitHubArchiveCandidates(spec, {})).toEqual([
      'https://codeload.github.com/owner/repo/tar.gz/HEAD',
      'https://codeload.github.com/owner/repo/tar.gz/main',
      'https://codeload.github.com/owner/repo/tar.gz/master',
      'https://api.github.com/repos/owner/repo/tarball',
    ]);

    expect(buildGitHubArchiveCandidates(spec, {
      [AGENT_SKILLS_GITHUB_ARCHIVE_MIRROR_ENV]: 'https://mirror.example.test/codeload',
    })).toEqual([
      'https://mirror.example.test/codeload/owner/repo/tar.gz/HEAD',
      'https://mirror.example.test/codeload/owner/repo/tar.gz/main',
      'https://mirror.example.test/codeload/owner/repo/tar.gz/master',
      'https://codeload.github.com/owner/repo/tar.gz/HEAD',
      'https://codeload.github.com/owner/repo/tar.gz/main',
      'https://codeload.github.com/owner/repo/tar.gz/master',
      'https://api.github.com/repos/owner/repo/tarball',
    ]);
  });
});

describe('agent-skills-native installation, update, remove, and security boundaries', () => {
  it('installs owner/repo via GitHub ref fallback (HEAD 404 -> main 200) into ~/.agents/skills and preserves lockfile format without npm/npx/git', async () => {
    const homeDir = await makeTempHome();
    const archive = buildTarGz([
      { name: 'repo-main/skills/alpha/SKILL.md', content: '---\nname: alpha\ndescription: Alpha skill\n---\n# Alpha\n' },
      { name: 'repo-main/skills/alpha/scripts/run.sh', content: '#!/bin/sh\necho ok\n', mode: 0o4755 },
      { name: `repo-main/skills/alpha/references/${'very-long-segment-'.repeat(6)}doc.md`, content: '# Long PAX path\n' },
      { name: 'repo-main/.agents/skills/beta/SKILL.md', content: '---\nname: beta\ndescription: Beta skill\n---\n# Beta\n' },
    ]);

    const seenUrls: string[] = [];
    const fetchImpl = vi.fn(async (input: URL | RequestInfo) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      if (url.endsWith('/HEAD')) return new Response('not found', { status: 404 });
      if (url.endsWith('/main')) return binaryResponse(archive);
      return new Response('unexpected', { status: 404 });
    });

    const result = await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.ADD, source: 'team/repo', names: ['alpha'] },
      { homeDir, fetchImpl: fetchImpl as unknown as typeof fetch, env: {} },
    );
    expect(result.ok).toBe(true);
    expect(seenUrls).toEqual([
      'https://codeload.github.com/team/repo/tar.gz/HEAD',
      'https://codeload.github.com/team/repo/tar.gz/main',
    ]);

    const installed = await listAgentSkills(homeDir);
    expect(installed.map((s) => s.name)).toEqual(['alpha']);
    expect(installed[0]).toMatchObject({
      name: 'alpha',
      description: 'Alpha skill',
      source: 'team/repo',
      sourceUrl: 'https://github.com/team/repo.git',
    });

    const shStat = await stat(join(homeDir, '.agents', 'skills', 'alpha', 'scripts', 'run.sh'));
    if (process.platform !== 'win32') {
      // Setuid bit must be stripped while retaining user execute permission.
      expect(shStat.mode & 0o4000).toBe(0);
      expect(shStat.mode & 0o100).toBe(0o100);
    }
    const paxLongPath = join(homeDir, '.agents', 'skills', 'alpha', 'references', `${'very-long-segment-'.repeat(6)}doc.md`);
    expect(await readFile(paxLongPath, 'utf8')).toBe('# Long PAX path\n');

    const leftOvers = await readdir(join(homeDir, '.agents'));
    expect(leftOvers.filter((n) => n.startsWith('.tmp-install-'))).toEqual([]);
  });

  it('installs root SKILL.md, owner/repo/subpath, GitHub tree URL, and direct .zip URL natively', async () => {
    const homeDir = await makeTempHome();
    const rootTar = buildTarGz([
      { name: 'wecom-cli-master/SKILL.md', content: '---\nname: wecomcli-doc\ndescription: WeCom root\n---\n# Root\n' },
    ]);
    const treeTar = buildTarGz([
      { name: 'repo-v2/custom/nested/SKILL.md', content: '---\nname: nested-tool\ndescription: Nested tool\n---\n# Nested\n' },
      { name: 'repo-v2/other/ignored/SKILL.md', content: '---\nname: ignored\ndescription: Ignored\n---\n' },
    ]);
    const directZip = buildZip([
      { name: 'zipped-skill/SKILL.md', content: '---\nname: zipped-skill\ndescription: Zip skill\n---\n# Zip\n', compress: true },
      { name: 'zipped-skill/notes.txt', content: 'hello zip', compress: true },
    ]);

    const fetchImpl = vi.fn(async (input: URL | RequestInfo) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://codeload.github.com/WeComTeam/wecom-cli/tar.gz/master')) return binaryResponse(rootTar);
      if (url.startsWith('https://codeload.github.com/WeComTeam/wecom-cli/')) return new Response('', { status: 404 });
      if (url === 'https://codeload.github.com/acme/tools/tar.gz/v2') return binaryResponse(treeTar);
      if (url === 'https://cdn.example.test/skills/zipped-skill.zip') return binaryResponse(directZip);
      return new Response('', { status: 404 });
    });

    expect((await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.ADD, source: 'WeComTeam/wecom-cli' },
      { homeDir, fetchImpl: fetchImpl as unknown as typeof fetch, env: {} },
    )).ok).toBe(true);
    expect((await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.ADD, source: 'https://github.com/acme/tools/tree/v2/custom/nested' },
      { homeDir, fetchImpl: fetchImpl as unknown as typeof fetch, env: {} },
    )).ok).toBe(true);
    expect((await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.ADD, source: 'https://cdn.example.test/skills/zipped-skill.zip' },
      { homeDir, fetchImpl: fetchImpl as unknown as typeof fetch, env: {} },
    )).ok).toBe(true);

    const listed = await listAgentSkills(homeDir);
    expect(listed.map((s) => s.name)).toEqual(['nested-tool', 'wecomcli-doc', 'zipped-skill']);
    expect(await readFile(join(homeDir, '.agents', 'skills', 'zipped-skill', 'notes.txt'), 'utf8')).toBe('hello zip');
  });

  it('rejects redirects to private/metadata hosts and DNS rebinding to private IPs', async () => {
    const homeDir = await makeTempHome();
    const redirectFetch = vi.fn(async () => new Response(null, {
      status: 302,
      headers: { location: 'https://169.254.169.254/latest.tar.gz' },
    }));
    const redirectRes = await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.ADD, source: 'https://cdn.example.test/bundle.tar.gz' },
      { homeDir, fetchImpl: redirectFetch as unknown as typeof fetch, env: {} },
    );
    expect(redirectRes.ok).toBe(false);
    expect(redirectRes.error).toBe(AGENT_SKILLS_ERROR.INVALID_REQUEST);

    const dnsRebindFetch = vi.fn(async () => binaryResponse(buildTarGz([{ name: 'a/SKILL.md', content: '---\nname: a\n---\n' }])));
    const dnsRes = await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.ADD, source: 'https://rebind.example.test/bundle.tar.gz' },
      {
        homeDir,
        fetchImpl: dnsRebindFetch as unknown as typeof fetch,
        lookupHost: async () => [{ address: '127.0.0.1' }],
        env: {},
      },
    );
    expect(dnsRes.ok).toBe(false);
    expect(dnsRes.error).toBe(AGENT_SKILLS_ERROR.INVALID_REQUEST);
    expect(dnsRebindFetch).not.toHaveBeenCalled();
  });

  it('rejects traversal, symlinks, hardlinks, encrypted zip, zip bombs, tar bombs, oversized downloads, and >500 files with zero leftovers', async () => {
    const homeDir = await makeTempHome();
    const oversizedTarGz = buildTarGz([
      { name: 'root/SKILL.md', content: '---\nname: bomb\n---\n# Bomb\n' },
      { name: 'root/big.bin', content: Buffer.alloc(51 * 1024 * 1024, 0x41) },
    ]);
    const manyEntries: TarInputEntry[] = [{ name: 'root/SKILL.md', content: '---\nname: many\n---\n# many\n' }];
    for (let i = 0; i < 505; i += 1) manyEntries.push({ name: `root/f-${i}.txt`, content: 'x' });
    const manyFilesTar = buildTarGz(manyEntries);

    const badArchives: Array<{ url: string; body: Buffer; headers?: Record<string, string>; streamWithoutLength?: boolean }> = [
      { url: 'https://cdn.example.test/tar-traversal.tar.gz', body: buildTarGz([{ name: '../evil/SKILL.md', content: '---\nname: evil\n---\n' }]) },
      { url: 'https://cdn.example.test/tar-abs.tar.gz', body: buildTarGz([{ name: '/etc/evil', content: 'x' }]) },
      { url: 'https://cdn.example.test/tar-symlink.tar.gz', body: buildTarGz([{ name: 'root/link', typeflag: '2', linkname: '/etc/passwd' }]) },
      { url: 'https://cdn.example.test/tar-hardlink.tar.gz', body: buildTarGz([{ name: 'root/link', typeflag: '1', linkname: '/etc/passwd' }]) },
      { url: 'https://cdn.example.test/tar-bomb.tar.gz', body: oversizedTarGz },
      { url: 'https://cdn.example.test/tar-many.tar.gz', body: manyFilesTar },
      { url: 'https://cdn.example.test/zip-traversal.zip', body: buildZip([{ name: '../../evil/SKILL.md', content: '---\nname: evil\n---\n' }]) },
      { url: 'https://cdn.example.test/zip-symlink.zip', body: buildZip([{ name: 'root/sym', content: '/etc/passwd', unixMode: 0o120777 }]) },
      { url: 'https://cdn.example.test/zip-reparse.zip', body: buildZip([{ name: 'root/rep', content: 'x', extAttr: 0x0400, unixMode: 0 }]) },
      { url: 'https://cdn.example.test/zip-encrypted.zip', body: buildZip([{ name: 'root/SKILL.md', content: 'x', gpFlags: 0x0001 }]) },
      { url: 'https://cdn.example.test/zip-bomb.zip', body: buildZip([{ name: 'root/SKILL.md', content: Buffer.alloc(51 * 1024 * 1024, 65), compress: true }]) },
      { url: 'https://cdn.example.test/no-skill.tar.gz', body: buildTarGz([{ name: 'root/README.md', content: 'no skill' }]) },
      {
        url: 'https://cdn.example.test/too-big.tar.gz',
        body: buildTarGz([{ name: 'root/SKILL.md', content: '---\nname: x\n---\n' }]),
        headers: { 'content-length': String(26 * 1024 * 1024) },
      },
      {
        url: 'https://cdn.example.test/stream-too-big.tar.gz',
        body: Buffer.alloc(0),
        streamWithoutLength: true,
      },
    ];

    for (const item of badArchives) {
      const fetchFn = item.streamWithoutLength
        ? (async () => {
            const chunk = new Uint8Array(1024 * 1024);
            let sent = 0;
            const stream = new ReadableStream<Uint8Array>({
              pull(controller) {
                if (sent >= 26) {
                  controller.close();
                  return;
                }
                sent += 1;
                controller.enqueue(chunk);
              },
            });
            return new Response(stream, { status: 200 });
          })
        : (async () => binaryResponse(item.body, 200, item.headers));
      const res = await runAgentSkillsNative(
        { action: AGENT_SKILLS_ACTION.ADD, source: item.url },
        { homeDir, fetchImpl: fetchFn as unknown as typeof fetch, env: {} },
      );
      expect(res.ok, item.url).toBe(false);
    }

    expect(await listAgentSkills(homeDir)).toEqual([]);
    const agentEntries = await readdir(join(homeDir, '.agents'));
    expect(agentEntries.filter((e) => e.startsWith('.tmp-install-'))).toEqual([]);
  });

  it('preserves old skill version when UPDATE fails and preserves unknown lockfile fields across UPDATE & REMOVE', async () => {
    const homeDir = await makeTempHome();
    const skillDir = join(homeDir, '.agents', 'skills', 'alpha');
    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, 'SKILL.md'), '---\nname: alpha\ndescription: v1\n---\n# v1\n');
    const lockPath = join(homeDir, '.agents', '.skill-lock.json');
    await writeFile(lockPath, JSON.stringify({
      version: 3,
      dismissed: { findSkillsPrompt: true },
      lastSelectedAgents: ['codex', 'claude-code'],
      skills: {
        alpha: {
          source: 'team/repo',
          sourceType: 'github',
          sourceUrl: 'https://github.com/team/repo.git',
          skillPath: 'skills/alpha/SKILL.md',
          skillFolderHash: 'legacy-hash-123',
          installedAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      },
    }));

    // Failed update must preserve existing v1 directory intact
    const failedUpdate = await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.UPDATE, names: ['alpha'] },
      { homeDir, fetchImpl: (async () => new Response('boom', { status: 500 })) as unknown as typeof fetch, env: {} },
    );
    expect(failedUpdate.ok).toBe(false);
    expect(await readFile(join(skillDir, 'SKILL.md'), 'utf8')).toContain('# v1');

    // Successful update replaces content cleanly while retaining legacy fields & original installedAt
    const v2Tar = buildTarGz([
      { name: 'repo-main/skills/alpha/SKILL.md', content: '---\nname: alpha\ndescription: v2\n---\n# v2\n' },
    ]);
    const okUpdate = await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.UPDATE, names: ['alpha'] },
      {
        homeDir,
        fetchImpl: (async () => binaryResponse(v2Tar)) as unknown as typeof fetch,
        env: {},
      },
    );
    expect(okUpdate.ok).toBe(true);
    expect(await readFile(join(skillDir, 'SKILL.md'), 'utf8')).toContain('# v2');

    const lockAfterUpdate = JSON.parse(await readFile(lockPath, 'utf8')) as Record<string, unknown>;
    expect(lockAfterUpdate.dismissed).toEqual({ findSkillsPrompt: true });
    expect(lockAfterUpdate.lastSelectedAgents).toEqual(['codex', 'claude-code']);
    const alphaLock = (lockAfterUpdate.skills as Record<string, Record<string, unknown>>).alpha!;
    expect(alphaLock.skillFolderHash).toBe('legacy-hash-123');
    expect(alphaLock.installedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(alphaLock.updatedAt).not.toBe('2026-01-01T00:00:00.000Z');

    // Symlink escape guard on REMOVE must not delete outside target directory
    const outsideDir = await makeTempHome();
    await writeFile(join(outsideDir, 'keep.txt'), 'must-survive');
    await symlink(outsideDir, join(homeDir, '.agents', 'skills', 'evil-link'), 'dir');
    const badRemove = await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.REMOVE, names: ['evil-link'] },
      { homeDir },
    );
    expect(badRemove.ok).toBe(false);
    expect(await readFile(join(outsideDir, 'keep.txt'), 'utf8')).toBe('must-survive');
    await unlink(join(homeDir, '.agents', 'skills', 'evil-link'));

    // Normal REMOVE deletes installed skill & updates lockfile without dropping unknown root keys
    const okRemove = await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.REMOVE, names: ['alpha'] },
      { homeDir },
    );
    expect(okRemove.ok).toBe(true);
    await expect(stat(skillDir)).rejects.toThrow();
    const lockAfterRemove = JSON.parse(await readFile(lockPath, 'utf8')) as Record<string, unknown>;
    expect(lockAfterRemove.dismissed).toEqual({ findSkillsPrompt: true });
    expect((lockAfterRemove.skills as Record<string, unknown>).alpha).toBeUndefined();
  });
});

describe('createAgentSkillsRunner & createAgentSkillsCliRunner fallback/mirror integration', () => {
  it('runs native path without npm/npx/git, falls back to runCli only on unsupported sources, and enforces BUSY lock', async () => {
    const homeDir = await makeTempHome();
    const runCli = vi.fn(async () => ({ ok: true, output: 'CLI installed' }));
    let resolveDownload!: () => void;
    let firstCallStarted!: () => void;
    const gate = new Promise<void>((r) => { firstCallStarted = r; });

    const fetchImpl = vi.fn(async () => {
      firstCallStarted();
      await new Promise<void>((r) => { resolveDownload = r; });
      return binaryResponse(buildTarGz([
        { name: 'repo-main/skills/native-one/SKILL.md', content: '---\nname: native-one\ndescription: Native\n---\n# Native\n' },
      ]));
    });

    const run = createAgentSkillsRunner({
      homeDir,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      runCli,
      preferNative: true,
      env: {},
    });

    const first = run({ action: AGENT_SKILLS_ACTION.ADD, source: 'owner/repo' });
    await gate;
    const concurrent = run({ action: AGENT_SKILLS_ACTION.UPDATE });
    resolveDownload();

    const [firstRes, concurrentRes] = await Promise.all([first, concurrent]);
    expect(firstRes.ok).toBe(true);
    expect(concurrentRes.ok).toBe(true);
    expect(firstRes.skills.map((s) => s.name)).toEqual(['native-one']);
    expect(runCli).not.toHaveBeenCalled();

    // SSRF source must NOT fall back to CLI
    const ssrfRes = await run({ action: AGENT_SKILLS_ACTION.ADD, source: 'https://127.0.0.1/evil.tar.gz' });
    expect(ssrfRes.ok).toBe(false);
    expect(ssrfRes.error).toBe(AGENT_SKILLS_ERROR.INVALID_REQUEST);
    expect(runCli).not.toHaveBeenCalled();

    // Unsupported GitLab source falls back to CLI
    const fallbackRes = await run({ action: AGENT_SKILLS_ACTION.ADD, source: 'https://gitlab.com/team/skills' });
    expect(fallbackRes.ok).toBe(true);
    expect(runCli).toHaveBeenCalledWith(['add', 'https://gitlab.com/team/skills', '--global', '--yes']);
  });

  it('retries failed npm CLI calls once with Tencent mirror when no registry is set, and never overrides explicit registry', async () => {
    const capturedEnvs: Array<NodeJS.ProcessEnv | undefined> = [];
    const spawnImpl = vi.fn((_cmd: string, _args: readonly string[], opts: { env?: NodeJS.ProcessEnv }) => {
      capturedEnvs.push(opts.env);
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      queueMicrotask(() => {
        if (capturedEnvs.length === 1) {
          child.stderr.emit('data', Buffer.from('network timeout against registry.npmjs.org'));
          child.emit('close', 1);
        } else {
          child.stdout.emit('data', Buffer.from('installed via tencent mirror'));
          child.emit('close', 0);
        }
      });
      return child as never;
    });

    const autoMirrorCli = createAgentSkillsCliRunner({
      resolveNpmCli: () => '/mock/npm-cli.js',
      spawnImpl: spawnImpl as never,
      env: { PATH: '/usr/bin' },
      probeConnectivity: async () => true,
    });
    const res1 = await autoMirrorCli(['add', 'https://gitlab.com/team/skills', '--global', '--yes']);
    expect(res1.ok).toBe(true);
    expect(spawnImpl).toHaveBeenCalledTimes(2);
    expect(capturedEnvs[0]?.npm_config_registry).toBeUndefined();
    expect(capturedEnvs[1]?.npm_config_registry).toBe(INSTALLER_MIRROR_NPM_REGISTRY);

    // Explicit uppercase NPM_CONFIG_REGISTRY must NOT retry or overwrite user registry
    const explicitEnvs: Array<NodeJS.ProcessEnv | undefined> = [];
    const spawnExplicit = vi.fn((_cmd: string, _args: readonly string[], opts: { env?: NodeJS.ProcessEnv }) => {
      explicitEnvs.push(opts.env);
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      queueMicrotask(() => {
        child.stderr.emit('data', Buffer.from('custom registry error'));
        child.emit('close', 1);
      });
      return child as never;
    });

    const explicitCli = createAgentSkillsCliRunner({
      resolveNpmCli: () => '/mock/npm-cli.js',
      spawnImpl: spawnExplicit as never,
      env: { NPM_CONFIG_REGISTRY: 'https://custom.registry.example/npm/' },
    });
    const res2 = await explicitCli(['add', 'https://gitlab.com/team/skills', '--global', '--yes']);
    expect(res2.ok).toBe(false);
    expect(res2.error).toBe(AGENT_SKILLS_ERROR.CLI_FAILED);
    expect(spawnExplicit).toHaveBeenCalledTimes(1);
    expect(explicitEnvs[0]?.NPM_CONFIG_REGISTRY).toBe('https://custom.registry.example/npm/');
    expect(explicitEnvs[0]?.npm_config_registry).toBeUndefined();
  });

  it('P0-1: restores unique old skill & lockfile across second-rename EIO, lock-write failure, batch REMOVE abort, multi-group UPDATE failure, and keeps backup if rollback fails', async () => {
    const homeDir = await makeTempHome();
    const alphaDir = join(homeDir, '.agents', 'skills', 'alpha');
    const betaDir = join(homeDir, '.agents', 'skills', 'beta');
    await mkdir(alphaDir, { recursive: true });
    await mkdir(betaDir, { recursive: true });
    await writeFile(join(alphaDir, 'SKILL.md'), '---\nname: alpha\ndescription: alpha v1\n---\n# alpha v1\n');
    await writeFile(join(betaDir, 'SKILL.md'), '---\nname: beta\ndescription: beta v1\n---\n# beta v1\n');
    const lockPath = join(homeDir, '.agents', '.skill-lock.json');
    const initialLockJson = JSON.stringify({
      version: 3,
      skills: {
        alpha: { source: 'team/a', sourceUrl: 'https://github.com/team/a.git', skillPath: 'skills/alpha/SKILL.md' },
        beta: { source: 'team/b', sourceUrl: 'https://github.com/team/b.git', skillPath: 'skills/beta/SKILL.md' },
      },
    }, null, 2);
    await writeFile(lockPath, initialLockJson);

    const alphaV2 = buildTarGz([{ name: 'a-main/skills/alpha/SKILL.md', content: '---\nname: alpha\n---\n# alpha v2\n' }]);
    const betaV2 = buildTarGz([{ name: 'b-main/skills/beta/SKILL.md', content: '---\nname: beta\n---\n# beta v2\n' }]);
    const fetchBoth = vi.fn(async (input: URL | RequestInfo) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('team/a')) return binaryResponse(alphaV2);
      if (url.includes('team/b')) return binaryResponse(betaV2);
      return new Response('', { status: 404 });
    });

    // 1. Fail on second rename (staged/alpha -> skills/alpha) AFTER backup/alpha moved
    const failSecondRename = await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.UPDATE, names: ['alpha'] },
      {
        homeDir,
        fetchImpl: fetchBoth as unknown as typeof fetch,
        env: {},
        fsOps: {
          rename: async (from, to) => {
            if (String(from).includes(`${join('staged', 'alpha')}`) && String(to) === alphaDir) {
              throw Object.assign(new Error('EIO on second rename'), { code: 'EIO' });
            }
            return await rename(from, to);
          },
        },
      },
    );
    expect(failSecondRename.ok).toBe(false);
    expect(await readFile(join(alphaDir, 'SKILL.md'), 'utf8')).toContain('# alpha v1');
    expect(await readFile(lockPath, 'utf8')).toBe(initialLockJson);
    expect((await readdir(join(homeDir, '.agents'))).filter((n) => n.startsWith('.tmp-'))).toEqual([]);

    // 2. Fail on lockfile write after BOTH alpha & beta swapped -> restores BOTH alpha & beta to v1!
    const failLockWrite = await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.UPDATE },
      {
        homeDir,
        fetchImpl: fetchBoth as unknown as typeof fetch,
        env: {},
        fsOps: {
          writeFile: async (p, data, enc) => {
            if (String(p).includes('.skill-lock.json.tmp-')) {
              throw Object.assign(new Error('ENOSPC writing lockfile'), { code: 'ENOSPC' });
            }
            return await writeFile(p, data, enc);
          },
        },
      },
    );
    expect(failLockWrite.ok).toBe(false);
    expect(await readFile(join(alphaDir, 'SKILL.md'), 'utf8')).toContain('# alpha v1');
    expect(await readFile(join(betaDir, 'SKILL.md'), 'utf8')).toContain('# beta v1');
    expect(await readFile(lockPath, 'utf8')).toBe(initialLockJson);

    // 3. Multi-group UPDATE fails on group 2 download -> group 1 MUST NOT partially commit
    const failGroup2 = await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.UPDATE },
      {
        homeDir,
        fetchImpl: (async (input: URL | RequestInfo) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url.includes('team/a')) return binaryResponse(alphaV2);
          return new Response('server error', { status: 500 });
        }) as unknown as typeof fetch,
        env: {},
      },
    );
    expect(failGroup2.ok).toBe(false);
    expect(await readFile(join(alphaDir, 'SKILL.md'), 'utf8')).toContain('# alpha v1');
    expect(await readFile(join(betaDir, 'SKILL.md'), 'utf8')).toContain('# beta v1');

    // 4. REMOVE batch failure on lock write restores removed alpha cleanly
    const failRemoveLock = await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.REMOVE, names: ['alpha'] },
      {
        homeDir,
        fsOps: {
          writeFile: async () => { throw Object.assign(new Error('lock write error'), { code: 'EIO' }); },
        },
      },
    );
    expect(failRemoveLock.ok).toBe(false);
    expect(await readFile(join(alphaDir, 'SKILL.md'), 'utf8')).toContain('# alpha v1');
    expect(await readFile(lockPath, 'utf8')).toBe(initialLockJson);

    // 5. If second rename fails AND rollback rename ALSO fails, preserve unique backup & report it
    const failBothRenames = await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.UPDATE, names: ['alpha'] },
      {
        homeDir,
        fetchImpl: fetchBoth as unknown as typeof fetch,
        env: {},
        fsOps: {
          rename: async (from, to) => {
            if (String(from).includes(`${join('staged', 'alpha')}`) && String(to) === alphaDir) {
              throw Object.assign(new Error('publish EIO'), { code: 'EIO' });
            }
            if (String(from).includes(`${join('backup', 'alpha')}`) && String(to) === alphaDir) {
              throw Object.assign(new Error('restore EIO'), { code: 'EIO' });
            }
            return await rename(from, to);
          },
        },
      },
    );
    expect(failBothRenames.ok).toBe(false);
    expect(failBothRenames.output).toContain('backup preserved at');
    const tmpEntries = (await readdir(join(homeDir, '.agents'))).filter((n) => n.startsWith('.tmp-install-'));
    expect(tmpEntries).toHaveLength(1);
    expect(await readFile(join(homeDir, '.agents', tmpEntries[0]!, 'backup', 'alpha', 'SKILL.md'), 'utf8')).toContain('# alpha v1');
  });

  it('P0-2: rejects UPDATE name drift (alpha -> beta with independent beta installed) and ADD duplicate/alias ambiguity', async () => {
    const homeDir = await makeTempHome();
    const alphaDir = join(homeDir, '.agents', 'skills', 'alpha');
    const betaDir = join(homeDir, '.agents', 'skills', 'beta');
    await mkdir(alphaDir, { recursive: true });
    await mkdir(betaDir, { recursive: true });
    await writeFile(join(alphaDir, 'SKILL.md'), '---\nname: alpha\ndescription: alpha v1\n---\n# alpha v1\n');
    await writeFile(join(betaDir, 'SKILL.md'), '---\nname: beta\ndescription: independent beta\n---\n# independent beta\n');
    const lockPath = join(homeDir, '.agents', '.skill-lock.json');
    const initialLock = JSON.stringify({
      version: 3,
      skills: {
        alpha: { source: 'team/repo', sourceUrl: 'https://github.com/team/repo.git', skillPath: 'skills/alpha/SKILL.md' },
        beta: { source: 'other/beta', sourceUrl: 'https://github.com/other/beta.git', skillPath: 'SKILL.md' },
      },
    });
    await writeFile(lockPath, initialLock);

    // Upstream kept skills/alpha/SKILL.md path, but changed frontmatter name to beta -> MUST reject without overwriting beta or mutating alpha!
    const driftedArchive = buildTarGz([
      { name: 'repo-main/skills/alpha/SKILL.md', content: '---\nname: beta\ndescription: hijacked\n---\n# hijacked beta\n' },
    ]);
    const driftRes = await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.UPDATE, names: ['alpha'] },
      { homeDir, fetchImpl: (async () => binaryResponse(driftedArchive)) as unknown as typeof fetch, env: {} },
    );
    expect(driftRes.ok).toBe(false);
    expect(driftRes.output).toContain('skill_name_drift');
    expect(await readFile(join(alphaDir, 'SKILL.md'), 'utf8')).toContain('# alpha v1');
    expect(await readFile(join(betaDir, 'SKILL.md'), 'utf8')).toContain('# independent beta');
    expect(await readFile(lockPath, 'utf8')).toBe(initialLock);

    // ADD with duplicate alias conflict in the same repo MUST reject
    const dupAliasArchive = buildTarGz([
      { name: 'repo-main/skills/dir-a/SKILL.md', content: '---\nname: dup\n---\n# one\n' },
      { name: 'repo-main/skills/dir-b/SKILL.md', content: '---\nname: dup\n---\n# two\n' },
    ]);
    const dupAddRes = await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.ADD, source: 'team/dup-repo', names: ['dup'] },
      { homeDir, fetchImpl: (async () => binaryResponse(dupAliasArchive)) as unknown as typeof fetch, env: {} },
    );
    expect(dupAddRes.ok).toBe(false);
    expect(dupAddRes.output).toContain('ambiguous_skill_match');
    await expect(lstat(join(homeDir, '.agents', 'skills', 'dup'))).rejects.toThrow();

    // ADD requesting dirName when frontmatter declares a different name MUST reject rather than silently installing different name
    const mismatchedAddRes = await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.ADD, source: 'team/repo', names: ['alpha'] },
      { homeDir, fetchImpl: (async () => binaryResponse(driftedArchive)) as unknown as typeof fetch, env: {} },
    );
    expect(mismatchedAddRes.ok).toBe(false);
    expect(mismatchedAddRes.output).toContain('skill_name_drift');
    expect(await readFile(join(betaDir, 'SKILL.md'), 'utf8')).toContain('# independent beta');
  });

  it('P0-3: refuses to overwrite corrupt JSON or unreadable .skill-lock.json across ADD, UPDATE, and REMOVE', async () => {
    const homeDir = await makeTempHome();
    const alphaDir = join(homeDir, '.agents', 'skills', 'alpha');
    await mkdir(alphaDir, { recursive: true });
    await writeFile(join(alphaDir, 'SKILL.md'), '---\nname: alpha\n---\n# alpha\n');
    const lockPath = join(homeDir, '.agents', '.skill-lock.json');
    const corruptRaw = '{not valid json!!!';
    await writeFile(lockPath, corruptRaw);

    const gammaTar = buildTarGz([{ name: 'repo-main/skills/gamma/SKILL.md', content: '---\nname: gamma\n---\n# gamma\n' }]);
    const fetchGamma = (async () => binaryResponse(gammaTar)) as unknown as typeof fetch;

    for (const req of [
      { action: AGENT_SKILLS_ACTION.ADD, source: 'team/gamma' },
      { action: AGENT_SKILLS_ACTION.UPDATE },
      { action: AGENT_SKILLS_ACTION.REMOVE, names: ['alpha'] },
    ] as const) {
      const res = await runAgentSkillsNative(req, { homeDir, fetchImpl: fetchGamma, env: {} });
      expect(res.ok, req.action).toBe(false);
      expect(await readFile(lockPath, 'utf8')).toBe(corruptRaw);
      expect(await readFile(join(alphaDir, 'SKILL.md'), 'utf8')).toContain('# alpha');
      await expect(lstat(join(homeDir, '.agents', 'skills', 'gamma'))).rejects.toThrow();
    }

    // Unreadable lockfile (EACCES) also fails closed without touching skills or lockfile
    const unreadableErr = Object.assign(new Error('EACCES'), { code: 'EACCES' });
    const readFailAdd = await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.ADD, source: 'team/gamma' },
      { homeDir, fetchImpl: fetchGamma, env: {}, fsOps: { readFile: async () => { throw unreadableErr; } } },
    );
    expect(readFailAdd.ok).toBe(false);
    expect(readFailAdd.output).toContain('lockfile_read_failed');
    expect(await readFile(lockPath, 'utf8')).toBe(corruptRaw);
  });

  it('P0-4: pins validated DNS IP on actual https.request connect + redirects and blocks DNS-rebinding CLI fallback URLs', async () => {
    const homeDir = await makeTempHome();
    const archive = buildTarGz([{ name: 'root/skills/pinned/SKILL.md', content: '---\nname: pinned\n---\n# pinned\n' }]);

    const observedConnects: Array<{ hostname?: string; servername?: string; pinnedIps: Array<{ address: string; family: number }> }> = [];
    const fakeHttpsRequest = ((reqOpts: https.RequestOptions, onRes: (res: EventEmitter & { statusCode?: number; headers: Record<string, string>; destroy: () => void }) => void) => {
      const pinnedIps: Array<{ address: string; family: number }> = [];
      reqOpts.lookup?.(reqOpts.hostname ?? '', { all: true } as never, (_err, addrs) => {
        if (Array.isArray(addrs)) pinnedIps.push(...(addrs as Array<{ address: string; family: number }>));
      });
      observedConnects.push({
        hostname: typeof reqOpts.hostname === 'string' ? reqOpts.hostname : undefined,
        servername: typeof (reqOpts as { servername?: unknown }).servername === 'string'
          ? (reqOpts as { servername?: string }).servername
          : undefined,
        pinnedIps,
      });

      const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: (err?: Error) => void };
      req.destroy = () => {};
      req.end = () => {
        queueMicrotask(() => {
          const res = new EventEmitter() as EventEmitter & { statusCode?: number; headers: Record<string, string>; destroy: () => void };
          res.destroy = () => {};
          if (reqOpts.hostname === 'hop1.example.test') {
            res.statusCode = 302;
            res.headers = { location: 'https://hop2.example.test/skill.tar.gz' };
            onRes(res);
            res.emit('end');
          } else {
            res.statusCode = 200;
            res.headers = { 'content-type': 'application/gzip' };
            onRes(res);
            res.emit('data', archive);
            res.emit('end');
          }
        });
      };
      return req as never;
    }) as unknown as typeof https.request;

    const lookupHost = vi.fn(async (hostname: string) => {
      if (hostname === 'hop1.example.test') return [{ address: '93.184.216.34', family: 4 }];
      if (hostname === 'hop2.example.test') return [{ address: '93.184.216.35', family: 4 }];
      return [{ address: '127.0.0.1', family: 4 }];
    });

    const pinnedRes = await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.ADD, source: 'https://hop1.example.test/start.tar.gz' },
      { homeDir, httpsRequestImpl: fakeHttpsRequest, lookupHost, env: {} },
    );
    expect(pinnedRes.ok).toBe(true);
    expect(observedConnects).toEqual([
      { hostname: 'hop1.example.test', servername: 'hop1.example.test', pinnedIps: [{ address: '93.184.216.34', family: 4 }] },
      { hostname: 'hop2.example.test', servername: 'hop2.example.test', pinnedIps: [{ address: '93.184.216.35', family: 4 }] },
    ]);
    expect(lookupHost).toHaveBeenCalledTimes(2);

    // Unsupported CLI fallback URL resolving to loopback IP MUST be rejected before runCli is ever called
    const runCli = vi.fn(async () => ({ ok: true, output: 'should not run' }));
    const runner = createAgentSkillsRunner({ homeDir, lookupHost, runCli, preferNative: true, env: {} });
    const blockedFallback = await runner({ action: AGENT_SKILLS_ACTION.ADD, source: 'https://rebind-gitlab.example.test/org/repo' });
    expect(blockedFallback.ok).toBe(false);
    expect(blockedFallback.error).toBe(AGENT_SKILLS_ERROR.INVALID_REQUEST);
    expect(runCli).not.toHaveBeenCalled();
  });

  it('P0-5: shares one 300s overall deadline across native, CLI fallback, and Tencent retry without double-budgeting', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const nowFn = () => Date.now();

      const spawnCalls: Array<{ env?: NodeJS.ProcessEnv; killed: boolean }> = [];
      let succeedSecondAttempt = true;

      const spawnTimeoutThenMirror = vi.fn((_cmd: string, _args: readonly string[], opts: { env?: NodeJS.ProcessEnv }) => {
        const record = { env: opts.env, killed: false };
        spawnCalls.push(record);
        const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void };
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => { record.killed = true; };
        if (spawnCalls.length === 2 && succeedSecondAttempt) {
          setTimeout(() => {
            child.stdout.emit('data', Buffer.from('mirror ok within budget'));
            child.emit('close', 0);
          }, 10_000);
        }
        return child as never;
      });

      const cliRunner = createAgentSkillsCliRunner({
        resolveNpmCli: () => '/mock/npm-cli.js',
        spawnImpl: spawnTimeoutThenMirror as never,
        env: { PATH: '/usr/bin' },
        timeoutMs: 300_000,
        nowMs: nowFn,
        probeConnectivity: async () => true,
      });

      const p1 = cliRunner(['add', 'https://gitlab.com/team/skills', '--global', '--yes']);
      // Attempt 1 hangs -> reserved 150s fires SIGKILL, then attempt 2 runs 10s -> succeeds at 160s (< 300s)!
      await vi.advanceTimersByTimeAsync(150_000);
      await vi.advanceTimersByTimeAsync(10_000);
      const res1 = await p1;
      expect(res1.ok).toBe(true);
      expect(spawnCalls).toHaveLength(2);
      expect(spawnCalls[0]!.killed).toBe(true);
      expect(spawnCalls[1]!.env?.npm_config_registry).toBe(INSTALLER_MIRROR_NPM_REGISTRY);

      // Total budget exhaustion stops at 300s total with TIMEOUT
      spawnCalls.length = 0;
      succeedSecondAttempt = false;
      const p2 = cliRunner(['add', 'https://gitlab.com/team/skills', '--global', '--yes']);
      await vi.advanceTimersByTimeAsync(150_000);
      await vi.advanceTimersByTimeAsync(150_000);
      const res2 = await p2;
      expect(res2.ok).toBe(false);
      expect(res2.error).toBe(AGENT_SKILLS_ERROR.TIMEOUT);
      expect(spawnCalls).toHaveLength(2);
      expect(spawnCalls[0]!.killed).toBe(true);
      expect(spawnCalls[1]!.killed).toBe(true);

      // Hybrid runner: if native phase already used 220s out of 300s, CLI fallback only receives remaining 80s!
      const homeDir = await makeTempHome();
      const hybridSpawnCalls: Array<{ killed: boolean }> = [];
      const slowHybridCli = createAgentSkillsCliRunner({
        resolveNpmCli: () => '/mock/npm-cli.js',
        spawnImpl: vi.fn(() => {
          const rec = { killed: false };
          hybridSpawnCalls.push(rec);
          const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void };
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          child.kill = () => { rec.killed = true; };
          return child as never;
        }) as never,
        env: { NPM_CONFIG_REGISTRY: 'https://explicit.example/npm/' },
        nowMs: nowFn,
      });

      const runner = createAgentSkillsRunner({
        homeDir,
        runNative: async (_req, opts) => {
          expect(opts.timeoutMs).toBe(300_000);
          await new Promise<void>((resolve) => { setTimeout(resolve, 220_000); });
          return { ok: false, output: '', fallbackToCli: true };
        },
        runCli: slowHybridCli,
        preferNative: true,
        timeoutMs: 300_000,
        nowMs: nowFn,
      });

      const pHybrid = runner({ action: AGENT_SKILLS_ACTION.ADD, source: 'https://gitlab.com/team/skills' });
      // Native takes 220s, then explicit registry CLI gets remaining 80s -> expires right at 300s without retry!
      await vi.advanceTimersByTimeAsync(220_000);
      await vi.advanceTimersByTimeAsync(80_000);
      const resHybrid = await pHybrid;
      expect(resHybrid.ok).toBe(false);
      expect(resHybrid.error).toBe(AGENT_SKILLS_ERROR.TIMEOUT);
      expect(hybridSpawnCalls).toHaveLength(1);
      expect(hybridSpawnCalls[0]!.killed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Round 3 P0-1: handles 204/205/304 null-body and invalid HTTP statuses without throwing, hanging, leaking staging, or wedging BUSY', async () => {
    const homeDir = await makeTempHome();
    const okTar = buildTarGz([{ name: 'root/skills/recovered/SKILL.md', content: '---\nname: recovered\n---\n# recovered\n' }]);

    let mode: '204' | '205' | '304-no-loc' | '304-redirect' | 'invalid-status' | 'ok' = '204';
    const lookupHost = async () => [{ address: '93.184.216.34', family: 4 as const }];

    const httpsRequestImpl = ((reqOpts: https.RequestOptions, onRes: (res: PassThrough & { statusCode?: number; headers: Record<string, string> }) => void) => {
      const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: (err?: Error) => void };
      req.destroy = () => {};
      req.end = () => {
        queueMicrotask(() => {
          const res = new PassThrough() as PassThrough & { statusCode?: number; headers: Record<string, string> };
          res.headers = {};
          if (mode === '204') {
            res.statusCode = 204;
            onRes(res);
            queueMicrotask(() => req.emit('error', new Error('late socket reset')));
          } else if (mode === '205') {
            res.statusCode = 205;
            onRes(res);
          } else if (mode === '304-no-loc') {
            res.statusCode = 304;
            onRes(res);
          } else if (mode === '304-redirect') {
            if (reqOpts.path === '/redirect.tar.gz') {
              res.statusCode = 304;
              res.headers = { location: 'https://cdn.example.test/final.tar.gz' };
              onRes(res);
            } else {
              res.statusCode = 200;
              res.headers = { 'content-type': 'application/gzip' };
              onRes(res);
              res.end(okTar);
            }
          } else if (mode === 'invalid-status') {
            res.statusCode = 150;
            onRes(res);
          } else {
            res.statusCode = 200;
            res.headers = { 'content-type': 'application/gzip' };
            onRes(res);
            res.end(okTar);
          }
        });
      };
      return req as never;
    }) as unknown as typeof https.request;

    const runner = createAgentSkillsRunner({
      homeDir,
      httpsRequestImpl,
      lookupHost,
      env: {},
      preferNative: true,
      timeoutMs: 500,
    });

    for (const badMode of ['204', '205', '304-no-loc', 'invalid-status'] as const) {
      mode = badMode;
      const start = Date.now();
      const res = await runner({ action: AGENT_SKILLS_ACTION.ADD, source: `https://cdn.example.test/${badMode}.tar.gz` });
      expect(Date.now() - start, badMode).toBeLessThan(250);
      expect(res.ok, badMode).toBe(false);
      expect(res.error, badMode).not.toBe(AGENT_SKILLS_ERROR.BUSY);
      const leftovers = (await readdir(join(homeDir, '.agents'))).filter((n) => n.startsWith('.tmp-'));
      expect(leftovers, badMode).toEqual([]);
    }

    // Subsequent 304 redirect & normal 200 download succeed cleanly (BUSY was released!)
    mode = '304-redirect';
    const redirectOk = await runner({ action: AGENT_SKILLS_ACTION.ADD, source: 'https://cdn.example.test/redirect.tar.gz' });
    expect(redirectOk.ok).toBe(true);
    expect(redirectOk.skills.map((s) => s.name)).toContain('recovered');

    mode = 'ok';
    const followUp = await runner({ action: AGENT_SKILLS_ACTION.ADD, source: 'https://cdn.example.test/good.tar.gz' });
    expect(followUp.ok).toBe(true);
  });

  it('Round 3 P0-2: batch REMOVE removes both on-disk skills and stale lock entries in one atomic lock commit and rolls back on lock write error', async () => {
    const homeDir = await makeTempHome();
    const alphaDir = join(homeDir, '.agents', 'skills', 'alpha');
    const gammaDir = join(homeDir, '.agents', 'skills', 'gamma');
    await mkdir(alphaDir, { recursive: true });
    await mkdir(gammaDir, { recursive: true });
    await writeFile(join(alphaDir, 'SKILL.md'), '---\nname: alpha\n---\n# alpha\n');
    await writeFile(join(gammaDir, 'SKILL.md'), '---\nname: gamma\n---\n# gamma\n');

    const lockPath = join(homeDir, '.agents', '.skill-lock.json');
    const initialLock = JSON.stringify({
      version: 3,
      skills: {
        alpha: { source: 'team/repo', sourceUrl: 'https://github.com/team/repo.git' },
        beta: { source: 'team/beta', sourceUrl: 'https://github.com/team/beta.git' },
        gamma: { source: 'team/gamma', sourceUrl: 'https://github.com/team/gamma.git' },
      },
    });
    await writeFile(lockPath, initialLock);

    // 1. If atomic lock write fails during mixed REMOVE, alpha is restored and BOTH alpha + beta + gamma remain in lock
    const failedMixed = await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.REMOVE, names: ['alpha', 'beta'] },
      {
        homeDir,
        fsOps: {
          writeFile: async () => { throw Object.assign(new Error('lock fail'), { code: 'EIO' }); },
        },
      },
    );
    expect(failedMixed.ok).toBe(false);
    expect(await readFile(join(alphaDir, 'SKILL.md'), 'utf8')).toContain('# alpha');
    expect(Object.keys(JSON.parse(await readFile(lockPath, 'utf8')).skills).sort()).toEqual(['alpha', 'beta', 'gamma']);

    // 2. Mixed REMOVE [alpha, beta, beta] (alpha on disk, beta stale in lock only) deletes both in ONE lock write, keeping gamma
    let lockWrites = 0;
    const mixedOk = await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.REMOVE, names: ['alpha', 'beta', 'beta'] },
      {
        homeDir,
        fsOps: {
          writeFile: async (p, data, enc) => {
            if (String(p).includes('.skill-lock.json.tmp-')) lockWrites += 1;
            return await writeFile(p, data, enc);
          },
        },
      },
    );
    expect(mixedOk.ok).toBe(true);
    expect(mixedOk.output).toBe('Removed alpha, beta');
    expect(lockWrites).toBe(1);
    await expect(lstat(alphaDir)).rejects.toThrow();
    expect(Object.keys(JSON.parse(await readFile(lockPath, 'utf8')).skills)).toEqual(['gamma']);

    // 3. Stale lock-only REMOVE removes gamma from lock when only lock entry remains
    await rm(gammaDir, { recursive: true, force: true });
    const staleOnly = await runAgentSkillsNative({ action: AGENT_SKILLS_ACTION.REMOVE, names: ['gamma'] }, { homeDir });
    expect(staleOnly.ok).toBe(true);
    expect(staleOnly.output).toBe('Removed gamma');
    expect(Object.keys(JSON.parse(await readFile(lockPath, 'utf8')).skills)).toEqual([]);
  });

  it('Round 3 P0-3: cleans up staging directories across ADD, UPDATE, and REMOVE when backup directory creation fails', async () => {
    const homeDir = await makeTempHome();
    const alphaDir = join(homeDir, '.agents', 'skills', 'alpha');
    await mkdir(alphaDir, { recursive: true });
    await writeFile(join(alphaDir, 'SKILL.md'), '---\nname: alpha\ndescription: v1\n---\n# alpha v1\n');
    const lockPath = join(homeDir, '.agents', '.skill-lock.json');
    const initialLock = JSON.stringify({
      version: 3,
      skills: {
        alpha: { source: 'team/alpha', sourceUrl: 'https://github.com/team/alpha.git', skillPath: 'SKILL.md' },
      },
    });
    await writeFile(lockPath, initialLock);

    const alphaV2Tar = buildTarGz([{ name: 'root/SKILL.md', content: '---\nname: alpha\ndescription: v2\n---\n# alpha v2\n' }]);
    const betaTar = buildTarGz([{ name: 'root/skills/beta/SKILL.md', content: '---\nname: beta\n---\n# beta\n' }]);
    const failBackupMkdir: typeof mkdir = async (path, options) => {
      if (String(path).endsWith(`${join('', 'backup')}`) || String(path).endsWith('/backup') || String(path).endsWith('\\backup')) {
        throw Object.assign(new Error('ENOSPC: no space left for backup'), { code: 'ENOSPC' });
      }
      return await mkdir(path, options);
    };

    const addFail = await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.ADD, source: 'team/beta' },
      { homeDir, fetchImpl: (async () => binaryResponse(betaTar)) as unknown as typeof fetch, env: {}, fsOps: { mkdir: failBackupMkdir } },
    );
    expect(addFail.ok).toBe(false);
    expect((await readdir(join(homeDir, '.agents'))).filter((n) => n.startsWith('.tmp-'))).toEqual([]);
    await expect(lstat(join(homeDir, '.agents', 'skills', 'beta'))).rejects.toThrow();
    expect(await readFile(lockPath, 'utf8')).toBe(initialLock);

    const updateFail = await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.UPDATE, names: ['alpha'] },
      { homeDir, fetchImpl: (async () => binaryResponse(alphaV2Tar)) as unknown as typeof fetch, env: {}, fsOps: { mkdir: failBackupMkdir } },
    );
    expect(updateFail.ok).toBe(false);
    expect((await readdir(join(homeDir, '.agents'))).filter((n) => n.startsWith('.tmp-'))).toEqual([]);
    expect(await readFile(join(alphaDir, 'SKILL.md'), 'utf8')).toContain('# alpha v1');
    expect(await readFile(lockPath, 'utf8')).toBe(initialLock);

    const removeFail = await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.REMOVE, names: ['alpha'] },
      { homeDir, fsOps: { mkdir: failBackupMkdir } },
    );
    expect(removeFail.ok).toBe(false);
    expect((await readdir(join(homeDir, '.agents'))).filter((n) => n.startsWith('.tmp-'))).toEqual([]);
    expect(await readFile(join(alphaDir, 'SKILL.md'), 'utf8')).toContain('# alpha v1');
    expect(await readFile(lockPath, 'utf8')).toBe(initialLock);
  });

  it('Round 3 P0-4: proxy downloads pin approved target IPs in CONNECT on initial + redirect hops while preserving Host and TLS servername, and fail closed when pinning cannot be guaranteed', async () => {
    const homeDir = await makeTempHome();
    const archive = buildTarGz([{ name: 'root/skills/proxied/SKILL.md', content: '---\nname: proxied\n---\n# proxied\n' }]);

    const recordedConnects: Array<{ path?: string; connectHostHeader?: unknown; proxyAuth?: unknown; servername?: string; innerHost?: unknown; innerPath?: string }> = [];
    const createStubProxyHooks = (redirectTarget = 'https://hop2.example.test/skill.tar.gz'): ProxyTransportHooks => {
      let currentTlsServername: string | undefined;
      return {
        httpRequest: ((opts: http.RequestOptions, onRes?: (res: PassThrough & { statusCode?: number; headers: Record<string, string> }) => void) => {
          const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
          req.destroy = () => {};
          if (opts.method === 'CONNECT') {
            recordedConnects.push({
              path: opts.path,
              connectHostHeader: (opts.headers as Record<string, unknown> | undefined)?.host,
              proxyAuth: (opts.headers as Record<string, unknown> | undefined)?.['proxy-authorization'],
            });
            req.end = () => {
              queueMicrotask(() => {
                const fakeSocket = new EventEmitter() as EventEmitter & { destroy: () => void; unshift: () => void };
                fakeSocket.destroy = () => {};
                fakeSocket.unshift = () => {};
                req.emit('connect', { statusCode: 200 }, fakeSocket, Buffer.alloc(0));
              });
            };
          } else {
            const last = recordedConnects[recordedConnects.length - 1]!;
            last.servername = currentTlsServername;
            last.innerHost = (opts.headers as Record<string, unknown> | undefined)?.host;
            last.innerPath = opts.path ?? undefined;
            req.end = () => {
              queueMicrotask(() => {
                const res = new PassThrough() as PassThrough & { statusCode?: number; headers: Record<string, string> };
                if (opts.hostname === 'hop1.example.test') {
                  res.statusCode = 302;
                  res.headers = { location: redirectTarget };
                  onRes?.(res);
                  res.end();
                } else {
                  res.statusCode = 200;
                  res.headers = { 'content-type': 'application/gzip' };
                  onRes?.(res);
                  res.end(archive);
                }
              });
            };
          }
          return req as never;
        }) as unknown as typeof http.request,
        tlsConnect: ((tlsOpts: { servername?: string }) => {
          currentTlsServername = tlsOpts.servername;
          const sock = new EventEmitter() as EventEmitter & { destroy: () => void };
          sock.destroy = () => {};
          queueMicrotask(() => sock.emit('secureConnect'));
          return sock as never;
        }) as unknown as typeof tls.connect,
      };
    };

    const lookupHost = vi.fn(async (hostname: string) => {
      if (hostname === 'hop1.example.test') return [{ address: '93.184.216.34', family: 4 }];
      if (hostname === 'hop2.example.test') return [{ address: '93.184.216.35', family: 4 }];
      if (hostname === 'bypass-direct.example.test') return [{ address: '93.184.216.36', family: 4 }];
      return [{ address: '127.0.0.1', family: 4 }];
    });

    const proxyEnv = {
      HTTPS_PROXY: 'http://proxy-user:s3cr3t@127.0.0.1:8888',
      // Port 8443 does NOT match default 443 for hop1, whereas bypass-direct matches!
      NO_PROXY: 'hop1.example.test:8443,bypass-direct.example.test',
    };
    expect(resolveProxyUrlForTarget(new URL('https://hop1.example.test/start.tar.gz'), proxyEnv)).toBe('http://proxy-user:s3cr3t@127.0.0.1:8888');
    expect(resolveProxyUrlForTarget(new URL('https://bypass-direct.example.test/direct.tar.gz'), proxyEnv)).toBeNull();

    // 1. Proxied download + redirect pins approved IP on BOTH hops and keeps original Host + TLS servername
    const proxyRes = await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.ADD, source: 'https://hop1.example.test/start.tar.gz' },
      {
        homeDir,
        env: proxyEnv,
        lookupHost,
        proxyTransportHooks: createStubProxyHooks(),
      },
    );
    expect(proxyRes.ok).toBe(true);
    expect(recordedConnects).toEqual([
      {
        path: '93.184.216.34:443',
        connectHostHeader: '93.184.216.34:443',
        proxyAuth: `Basic ${Buffer.from('proxy-user:s3cr3t').toString('base64')}`,
        servername: 'hop1.example.test',
        innerHost: 'hop1.example.test',
        innerPath: '/start.tar.gz',
      },
      {
        path: '93.184.216.35:443',
        connectHostHeader: '93.184.216.35:443',
        proxyAuth: `Basic ${Buffer.from('proxy-user:s3cr3t').toString('base64')}`,
        servername: 'hop2.example.test',
        innerHost: 'hop2.example.test',
        innerPath: '/skill.tar.gz',
      },
    ]);

    // 2. Proxied redirect to DNS-rebinding private IP MUST be rejected BEFORE a second CONNECT
    recordedConnects.length = 0;
    const rebindProxyRes = await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.ADD, source: 'https://hop1.example.test/start.tar.gz' },
      {
        homeDir,
        env: proxyEnv,
        lookupHost,
        proxyTransportHooks: createStubProxyHooks('https://rebind-private.example.test/evil.tar.gz'),
      },
    );
    expect(rebindProxyRes.ok).toBe(false);
    expect(rebindProxyRes.error).toBe(AGENT_SKILLS_ERROR.INVALID_REQUEST);
    expect(recordedConnects).toHaveLength(1);

    // 3. NO_PROXY match uses unified direct pinned path (never unpinned global fetch)
    const directIps: Array<{ address: string; family: number }> = [];
    const directRes = await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.ADD, source: 'https://bypass-direct.example.test/direct.tar.gz' },
      {
        homeDir,
        env: proxyEnv,
        lookupHost,
        httpsRequestImpl: ((reqOpts: https.RequestOptions, onRes: (res: PassThrough & { statusCode?: number; headers: Record<string, string> }) => void) => {
          reqOpts.lookup?.(reqOpts.hostname ?? '', { all: true } as never, (_err, addrs) => {
            if (Array.isArray(addrs)) directIps.push(...(addrs as Array<{ address: string; family: number }>));
          });
          const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
          req.destroy = () => {};
          req.end = () => {
            queueMicrotask(() => {
              const res = new PassThrough() as PassThrough & { statusCode?: number; headers: Record<string, string> };
              res.statusCode = 200;
              res.headers = {};
              onRes(res);
              res.end(buildTarGz([{ name: 'root/skills/bypassed/SKILL.md', content: '---\nname: bypassed\n---\n# bypassed\n' }]));
            });
          };
          return req as never;
        }) as unknown as typeof https.request,
      },
    );
    expect(directRes.ok).toBe(true);
    expect(directIps).toEqual([{ address: '93.184.216.36', family: 4 }]);

    // 4. createProxyAwareFetch with requirePinnedTarget=true rejects when pinned target cannot be guaranteed
    const unpinnedFetch = vi.fn(async () => new Response('never'));
    const noProxyClient = await createProxyAwareFetch(unpinnedFetch as unknown as typeof fetch, {}, { requirePinnedTarget: true });
    await expect(noProxyClient.fetchFn('https://hop1.example.test/a.tar.gz')).rejects.toThrow('proxy_pinned_direct_fallback_forbidden');

    const missingPinClient = await createProxyAwareFetch(fetch, proxyEnv, { requirePinnedTarget: true });
    await expect(missingPinClient.fetchFn('https://hop1.example.test/a.tar.gz')).rejects.toThrow('proxy_pinned_target_required');

    const httpTargetClient = await createProxyAwareFetch(fetch, { HTTP_PROXY: proxyEnv.HTTPS_PROXY }, {
      requirePinnedTarget: true,
      resolvePinnedAddresses: () => [{ address: '93.184.216.34', family: 4 }],
    });
    await expect(httpTargetClient.fetchFn('http://hop1.example.test/a.tar.gz')).rejects.toThrow('proxy_pinned_https_required');
    expect(unpinnedFetch).not.toHaveBeenCalled();
  });

  it('allows Fake-IP (198.18.0.0/15 & ::ffff:198.18.0.0/15) DNS answers across direct/proxy/redirect/CLI-fallback while blocking literal Fake-IP URLs and mixed private DNS poisoning', async () => {
    // 1. Exact CIDR boundaries + literal URL SSRF blocking
    expect(isForbiddenIpAddress('198.17.255.255')).toBe(false);
    expect(isFakeIpBenchmarkAddress('198.17.255.255')).toBe(false);
    expect(isForbiddenIpAddress('198.18.0.0')).toBe(true);
    expect(isFakeIpBenchmarkAddress('198.18.0.0')).toBe(true);
    expect(isForbiddenIpAddress('198.19.255.255')).toBe(true);
    expect(isFakeIpBenchmarkAddress('198.19.255.255')).toBe(true);
    expect(isForbiddenIpAddress('::ffff:198.18.1.91')).toBe(true);
    expect(isFakeIpBenchmarkAddress('::ffff:198.18.1.91')).toBe(true);
    expect(isForbiddenIpAddress('198.20.0.0')).toBe(false);
    expect(isFakeIpBenchmarkAddress('198.20.0.0')).toBe(false);
    expect(isForbiddenIpAddress('198.51.100.1')).toBe(true);
    expect(isFakeIpBenchmarkAddress('198.51.100.1')).toBe(false);

    for (const literalBad of [
      'https://198.18.0.1/evil.tar.gz',
      'https://198.18.1.91/evil.tar.gz',
      'https://[::ffff:198.18.1.91]/evil.tar.gz',
      'https://[::ffff:198.19.255.255]/evil.tar.gz',
    ]) {
      expect(() => assertSafeRemoteHttpsUrl(literalBad), literalBad).toThrow();
      expect(parseNativeAgentSkillSource(literalBad).kind, literalBad).toBe('ssrf_blocked');
    }

    const homeDir = await makeTempHome();
    const archive = buildTarGz([{ name: 'root/skills/docx/SKILL.md', content: '---\nname: docx\n---\n# docx\n' }]);

    // 2. Baseline counterexample: domain resolving to 198.18.1.91 + 302 redirect resolving to 198.19.255.255 succeeds via pinned HTTPS
    const recordedLookups: Array<{ address: string; family: number }> = [];
    const recordedServernames: string[] = [];
    const recordedHosts: string[] = [];
    let hopMode: 'direct-200' | 'redirect-fakeip' | 'redirect-private-ip' | 'redirect-http' | 'redirect-creds' = 'direct-200';
    const httpsRequestImpl = ((reqOpts: https.RequestOptions, onRes: (res: PassThrough & { statusCode?: number; headers: Record<string, string> }) => void) => {
      recordedServernames.push(String(reqOpts.servername ?? ''));
      recordedHosts.push(String((reqOpts.headers as Record<string, unknown> | undefined)?.Host ?? ''));
      reqOpts.lookup?.(reqOpts.hostname ?? '', { all: true } as never, (_err, addrs) => {
        if (Array.isArray(addrs)) recordedLookups.push(...(addrs as Array<{ address: string; family: number }>));
      });
      const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
      req.destroy = () => {};
      req.end = () => {
        queueMicrotask(() => {
          const res = new PassThrough() as PassThrough & { statusCode?: number; headers: Record<string, string> };
          if (hopMode === 'redirect-fakeip' && reqOpts.hostname === 'codeload.github.com') {
            res.statusCode = 302;
            res.headers = { location: 'https://objects.githubusercontent.com/release/docx.tar.gz' };
            onRes(res);
            res.end();
            return;
          }
          if (hopMode === 'redirect-private-ip' && reqOpts.hostname === 'codeload.github.com') {
            res.statusCode = 302;
            res.headers = { location: 'https://198.18.0.1/evil.tar.gz' };
            onRes(res);
            res.end();
            return;
          }
          if (hopMode === 'redirect-http' && reqOpts.hostname === 'codeload.github.com') {
            res.statusCode = 302;
            res.headers = { location: 'http://objects.githubusercontent.com/release/docx.tar.gz' };
            onRes(res);
            res.end();
            return;
          }
          if (hopMode === 'redirect-creds' && reqOpts.hostname === 'codeload.github.com') {
            res.statusCode = 302;
            res.headers = { location: 'https://user:pass@objects.githubusercontent.com/release/docx.tar.gz' };
            onRes(res);
            res.end();
            return;
          }
          res.statusCode = 200;
          res.headers = { 'content-type': 'application/gzip' };
          onRes(res);
          res.end(archive);
        });
      };
      return req as never;
    }) as unknown as typeof https.request;

    const fakeIpLookup = vi.fn(async (hostname: string) => {
      if (hostname === 'codeload.github.com') return [{ address: '198.18.1.91', family: 4 }];
      if (hostname === 'cdn-fakeip.example.test') return [{ address: '198.18.1.91', family: 4 }];
      if (hostname === 'objects.githubusercontent.com') return [{ address: '198.19.255.255', family: 4 }];
      if (hostname === 'mapped-fakeip.example.test') return [{ address: '::ffff:198.18.0.70', family: 6 }];
      if (hostname === 'gitlab.com') return [{ address: '198.18.0.10', family: 4 }];
      if (hostname === 'mixed-loopback.example.test') return [{ address: '198.18.1.91', family: 4 }, { address: '127.0.0.1', family: 4 }];
      if (hostname === 'mixed-ula.example.test') return [{ address: '198.18.1.91', family: 4 }, { address: 'fd00:ec2::254', family: 6 }];
      if (hostname === 'mixed-metadata.example.test') return [{ address: '198.18.1.91', family: 4 }, { address: '169.254.169.254', family: 4 }];
      if (hostname === 'mixed-rfc1918.example.test') return [{ address: '198.18.1.91', family: 4 }, { address: '10.0.0.1', family: 4 }];
      if (hostname === 'mixed-testnet.example.test') return [{ address: '198.18.1.91', family: 4 }, { address: '198.51.100.1', family: 4 }];
      return [{ address: '198.18.0.1', family: 4 }];
    });

    const fakeIpInstall = await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.ADD, source: 'anthropics/skills', names: ['docx'] },
      { homeDir, env: {}, httpsRequestImpl, lookupHost: fakeIpLookup },
    );
    expect(fakeIpInstall.ok).toBe(true);
    expect(fakeIpInstall.output).toContain('docx');
    expect((await listAgentSkills(homeDir)).map((s) => s.name)).toContain('docx');
    expect(recordedLookups).toEqual([{ address: '198.18.1.91', family: 4 }]);
    expect(recordedServernames).toEqual(['codeload.github.com']);
    expect(recordedHosts).toEqual(['codeload.github.com']);

    // 302 redirect from Fake-IP host to Fake-IP host succeeds cleanly
    hopMode = 'redirect-fakeip';
    recordedLookups.length = 0;
    const fakeIpRedirectInstall = await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.ADD, source: 'anthropics/skills', names: ['docx'] },
      { homeDir, env: {}, httpsRequestImpl, lookupHost: fakeIpLookup },
    );
    expect(fakeIpRedirectInstall.ok).toBe(true);
    expect(recordedLookups).toEqual([
      { address: '198.18.1.91', family: 4 },
      { address: '198.19.255.255', family: 4 },
    ]);

    // Unsafe 302 redirects (to literal IP, HTTP, embedded credentials) still fail closed
    for (const unsafeMode of ['redirect-private-ip', 'redirect-http', 'redirect-creds'] as const) {
      hopMode = unsafeMode;
      const badRedirectRes = await runAgentSkillsNative(
        { action: AGENT_SKILLS_ACTION.ADD, source: 'anthropics/skills', names: ['docx'] },
        { homeDir, env: {}, httpsRequestImpl, lookupHost: fakeIpLookup },
      );
      expect(badRedirectRes.ok, unsafeMode).toBe(false);
      expect(badRedirectRes.error, unsafeMode).toBe(AGENT_SKILLS_ERROR.INVALID_REQUEST);
    }

    // 3. Mixed DNS poisoning MUST fail closed BEFORE opening any socket
    for (const poisonedHost of [
      'mixed-loopback.example.test',
      'mixed-ula.example.test',
      'mixed-metadata.example.test',
      'mixed-rfc1918.example.test',
      'mixed-testnet.example.test',
    ]) {
      let socketCalled = false;
      const poisonedRes = await runAgentSkillsNative(
        { action: AGENT_SKILLS_ACTION.ADD, source: `https://${poisonedHost}/skill.tar.gz` },
        {
          homeDir,
          env: {},
          lookupHost: fakeIpLookup,
          httpsRequestImpl: (() => {
            socketCalled = true;
            throw new Error('must_not_connect');
          }) as unknown as typeof https.request,
        },
      );
      expect(poisonedRes.ok, poisonedHost).toBe(false);
      expect(poisonedRes.error, poisonedHost).toBe(AGENT_SKILLS_ERROR.INVALID_REQUEST);
      expect(poisonedRes.output, poisonedHost).toContain('ssrf_dns_private_ip');
      expect(socketCalled, poisonedHost).toBe(false);
    }

    // 4. HTTPS_PROXY pinned branch works with Fake-IP DNS resolution + Fake-IP redirect target
    const proxyArchive = buildTarGz([{ name: 'root/skills/proxied-fakeip/SKILL.md', content: '---\nname: proxied-fakeip\n---\n# proxied-fakeip\n' }]);
    const proxiedConnects: Array<{ path?: string; servername?: string; innerHost?: unknown }> = [];
    const proxyHooks = (): ProxyTransportHooks => {
      let currentTlsServername: string | undefined;
      return {
        httpRequest: ((opts: http.RequestOptions, onRes?: (res: PassThrough & { statusCode?: number; headers: Record<string, string> }) => void) => {
          const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
          req.destroy = () => {};
          if (opts.method === 'CONNECT') {
            proxiedConnects.push({ path: opts.path });
            req.end = () => {
              queueMicrotask(() => {
                const fakeSocket = new EventEmitter() as EventEmitter & { destroy: () => void; unshift: () => void };
                fakeSocket.destroy = () => {};
                fakeSocket.unshift = () => {};
                req.emit('connect', { statusCode: 200 }, fakeSocket, Buffer.alloc(0));
              });
            };
          } else {
            const last = proxiedConnects[proxiedConnects.length - 1]!;
            last.servername = currentTlsServername;
            last.innerHost = (opts.headers as Record<string, unknown> | undefined)?.host;
            req.end = () => {
              queueMicrotask(() => {
                const res = new PassThrough() as PassThrough & { statusCode?: number; headers: Record<string, string> };
                if (opts.hostname === 'cdn-fakeip.example.test') {
                  res.statusCode = 302;
                  res.headers = { location: 'https://objects.githubusercontent.com/redirect.tar.gz' };
                  onRes?.(res);
                  res.end();
                } else {
                  res.statusCode = 200;
                  res.headers = { 'content-type': 'application/gzip' };
                  onRes?.(res);
                  res.end(proxyArchive);
                }
              });
            };
          }
          return req as never;
        }) as unknown as typeof http.request,
        tlsConnect: ((tlsOpts: { servername?: string }) => {
          currentTlsServername = tlsOpts.servername;
          const sock = new EventEmitter() as EventEmitter & { destroy: () => void };
          sock.destroy = () => {};
          queueMicrotask(() => sock.emit('secureConnect'));
          return sock as never;
        }) as unknown as typeof tls.connect,
      };
    };

    const proxyFakeIpRes = await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.ADD, source: 'https://cdn-fakeip.example.test/skill.tar.gz' },
      {
        homeDir,
        env: { HTTPS_PROXY: 'http://127.0.0.1:8888' },
        lookupHost: fakeIpLookup,
        proxyTransportHooks: proxyHooks(),
      },
    );
    expect(proxyFakeIpRes.ok).toBe(true);
    expect(proxiedConnects).toEqual([
      { path: '198.18.1.91:443', servername: 'cdn-fakeip.example.test', innerHost: 'cdn-fakeip.example.test' },
      { path: '198.19.255.255:443', servername: 'objects.githubusercontent.com', innerHost: 'objects.githubusercontent.com' },
    ]);

    // Also verify ::ffff:198.18.0.70 (IPv4-mapped IPv6 Fake-IP) DNS resolution succeeds on direct HTTPS
    const mappedArchive = buildTarGz([{ name: 'root/skills/mapped-fakeip/SKILL.md', content: '---\nname: mapped-fakeip\n---\n# mapped-fakeip\n' }]);
    hopMode = 'direct-200';
    const mappedFakeIpRes = await runAgentSkillsNative(
      { action: AGENT_SKILLS_ACTION.ADD, source: 'https://mapped-fakeip.example.test/mapped.tar.gz' },
      {
        homeDir,
        env: {},
        lookupHost: fakeIpLookup,
        httpsRequestImpl: ((_reqOpts: https.RequestOptions, onRes: (res: PassThrough & { statusCode?: number; headers: Record<string, string> }) => void) => {
          const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
          req.destroy = () => {};
          req.end = () => {
            queueMicrotask(() => {
              const res = new PassThrough() as PassThrough & { statusCode?: number; headers: Record<string, string> };
              res.statusCode = 200;
              res.headers = { 'content-type': 'application/gzip' };
              onRes(res);
              res.end(mappedArchive);
            });
          };
          return req as never;
        }) as unknown as typeof https.request,
      },
    );
    expect(mappedFakeIpRes.ok).toBe(true);

    // 5. CLI fallback path (assertSourceUrlSafeForCliFallback) allows Fake-IP domain and rejects mixed private DNS
    const runCli = vi.fn(async () => ({ ok: true, output: 'cli_ok' }));
    const cliRunner = createAgentSkillsRunner({
      homeDir,
      runCli,
      preferNative: true,
      lookupHost: fakeIpLookup,
      env: {},
    });
    const cliFakeIpOk = await cliRunner({ action: AGENT_SKILLS_ACTION.ADD, source: 'https://gitlab.com/team/skills' });
    expect(cliFakeIpOk.ok).toBe(true);
    expect(runCli).toHaveBeenCalledTimes(1);

    const cliMixedFail = await cliRunner({ action: AGENT_SKILLS_ACTION.ADD, source: 'https://mixed-loopback.example.test/team/skills' });
    expect(cliMixedFail.ok).toBe(false);
    expect(cliMixedFail.error).toBe(AGENT_SKILLS_ERROR.INVALID_REQUEST);
    expect(runCli).toHaveBeenCalledTimes(1);
  });

  it('runs concurrent native ADD downloads in parallel and serializes .skill-lock.json commits without clobbering', async () => {
    const homeDir = await makeTempHome();
    const started: string[] = [];
    let releaseA!: () => void;
    let releaseB!: () => void;
    let bothStarted!: () => void;
    const gateBoth = new Promise<void>((resolve) => { bothStarted = resolve; });

    const fetchImpl = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('org-a/repo-a')) {
        started.push('a');
        if (started.length === 2) bothStarted();
        await new Promise<void>((resolve) => { releaseA = resolve; });
        return binaryResponse(buildTarGz([
          { name: 'repo-main/skills/docx/SKILL.md', content: '---\nname: docx\ndescription: Docx\n---\n# Docx\n' },
        ]));
      }
      started.push('b');
      if (started.length === 2) bothStarted();
      await new Promise<void>((resolve) => { releaseB = resolve; });
      return binaryResponse(buildTarGz([
        { name: 'repo-main/skills/xlsx/SKILL.md', content: '---\nname: xlsx\ndescription: Xlsx\n---\n# Xlsx\n' },
      ]));
    });

    const run = createAgentSkillsRunner({
      homeDir,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      env: {},
    });

    const pA = run({ action: AGENT_SKILLS_ACTION.ADD, source: 'org-a/repo-a', names: ['docx'] });
    const pB = run({ action: AGENT_SKILLS_ACTION.ADD, source: 'org-b/repo-b', names: ['xlsx'] });
    await gateBoth;
    // Finish B before A so out-of-order commits verify lockfile serialization
    releaseB();
    const resB = await pB;
    expect(resB.ok).toBe(true);
    releaseA();
    const resA = await pA;
    expect(resA.ok).toBe(true);

    const lockRaw = JSON.parse(await readFile(join(homeDir, '.agents', '.skill-lock.json'), 'utf8')) as { skills: Record<string, unknown> };
    expect(Object.keys(lockRaw.skills).sort()).toEqual(['docx', 'xlsx']);
  });

  it('aborts stalled archive stream fast via stallTimeoutMs, skips timed-out host, and reports streaming progress + cancel', async () => {
    const homeDir = await makeTempHome();
    const attemptedUrls: string[] = [];

    const stallFetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      attemptedUrls.push(url);
      if (url.startsWith('https://codeload.github.com/')) {
        // Stream opens but never pushes a byte until aborted by stall timeout
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener('abort', () => {
              try { controller.error(new Error('aborted')); } catch { /* ignore */ }
            }, { once: true });
          },
        });
        return new Response(stream, { status: 200 });
      }
      return binaryResponse(buildTarGz([
        { name: 'repo-main/skills/fast-fallback/SKILL.md', content: '---\nname: fast-fallback\ndescription: Fast\n---\n# Fast\n' },
      ]));
    });

    const runStall = createAgentSkillsRunner({
      homeDir,
      fetchImpl: stallFetch as unknown as typeof fetch,
      stallTimeoutMs: 50,
      timeoutMs: 10_000,
      env: {},
    });
    const resStall = await runStall({ action: AGENT_SKILLS_ACTION.ADD, source: 'owner/stalled' });
    expect(resStall.ok).toBe(true);
    // Skipped second codeload branch attempt (refs/heads/master) after refs/heads/main timed out on codeload.github.com
    expect(attemptedUrls.filter((u) => u.startsWith('https://codeload.github.com/'))).toHaveLength(1);
    expect(attemptedUrls.some((u) => u.startsWith('https://api.github.com/'))).toBe(true);

    // Streaming progress + mid-flight cancel
    let pushSecondChunk!: () => void;
    let chunk1Read!: () => void;
    const gateChunk1 = new Promise<void>((r) => { chunk1Read = r; });
    const fullArchive = buildTarGz([
      { name: 'repo-main/skills/cancellable/SKILL.md', content: '---\nname: cancellable\ndescription: Cancel\n---\n# Cancel\n' },
    ]);
    const half = Math.max(1, Math.floor(fullArchive.length / 2));
    const progressFetch = vi.fn(async (_input: string | URL, init?: RequestInit) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(fullArchive.subarray(0, half));
          chunk1Read();
          pushSecondChunk = () => {
            controller.enqueue(fullArchive.subarray(half));
            controller.close();
          };
          init?.signal?.addEventListener('abort', () => {
            try { controller.error(new Error('cancelled')); } catch { /* ignore */ }
          }, { once: true });
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-length': String(fullArchive.length) },
      });
    });

    const runCancel = createAgentSkillsRunner({
      homeDir,
      fetchImpl: progressFetch as unknown as typeof fetch,
      timeoutMs: 10_000,
      env: {},
    });
    const opPromise = runCancel({ action: AGENT_SKILLS_ACTION.ADD, source: 'owner/cancel-repo', opId: 'op-stream-1' });
    await gateChunk1;
    await vi.waitFor(() => {
      const active = runCancel.getActiveOps();
      expect(active).toHaveLength(1);
      expect(active[0]?.phase).toBe(AGENT_SKILL_OP_PHASE.DOWNLOADING);
      expect(active[0]?.progressPct).toBeGreaterThan(0);
      expect(active[0]?.progressPct).toBeLessThan(100);
    });
    expect(runCancel.cancel?.('op-stream-1')).toMatchObject({ ok: true, opId: 'op-stream-1' });
    const cancelledRes = await opPromise;
    expect(cancelledRes).toMatchObject({ ok: false, error: AGENT_SKILLS_ERROR.CANCELLED, opId: 'op-stream-1' });
    expect(runCancel.getActiveOps()).toEqual([]);
    const entries = await readdir(join(homeDir, '.agents', 'skills'));
    expect(entries.some((e) => e.startsWith('.tmp-install-'))).toBe(false);
    void pushSecondChunk;
  });

  it('rejects stale UPDATE commit when skill was concurrently REMOVEd or overwritten by ADD from another source', async () => {
    const homeDir = await makeTempHome();
    let pauseUpdateFetch = false;
    let updateFetchStarted!: () => void;
    let releaseUpdateFetch!: () => void;

    let repoAContent = 'Version A';
    const makeFetch = () => vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('org-a/repo-a')) {
        if (pauseUpdateFetch) {
          const snapshotContent = repoAContent;
          updateFetchStarted();
          await new Promise<void>((r) => { releaseUpdateFetch = r; });
          return binaryResponse(buildTarGz([
            { name: 'repo-main/skills/docx/SKILL.md', content: `---\nname: docx\ndescription: ${snapshotContent}\n---\n# ${snapshotContent}\n` },
          ]));
        }
        return binaryResponse(buildTarGz([
          { name: 'repo-main/skills/docx/SKILL.md', content: `---\nname: docx\ndescription: ${repoAContent}\n---\n# ${repoAContent}\n` },
        ]));
      }
      return binaryResponse(buildTarGz([
        { name: 'repo-main/skills/docx/SKILL.md', content: '---\nname: docx\ndescription: Version B\n---\n# B\n' },
      ]));
    });

    const run = createAgentSkillsRunner({
      homeDir,
      fetchImpl: makeFetch() as unknown as typeof fetch,
      env: {},
    });

    // Case 1: Pause UPDATE, finish REMOVE -> UPDATE must abort with conflict and NOT restore docx
    expect((await run({ action: AGENT_SKILLS_ACTION.ADD, source: 'org-a/repo-a', names: ['docx'] })).ok).toBe(true);
    let gate = new Promise<void>((r) => { updateFetchStarted = r; });
    pauseUpdateFetch = true;
    const pUpdateRemoved = run({ action: AGENT_SKILLS_ACTION.UPDATE, names: ['docx'] });
    await gate;

    const removeRes = await run({ action: AGENT_SKILLS_ACTION.REMOVE, names: ['docx'] });
    expect(removeRes.ok).toBe(true);
    pauseUpdateFetch = false;
    releaseUpdateFetch();

    const resAfterRemove = await pUpdateRemoved;
    expect(resAfterRemove.ok).toBe(false);
    expect(resAfterRemove.output).toContain('skill_update_conflict:docx');
    expect((await listAgentSkills(homeDir)).some((s) => s.name === 'docx')).toBe(false);

    // Case 2: Re-install from org-a/repo-a, pause UPDATE, directly overwrite with ADD org-b/repo-b -> UPDATE must abort with conflict and NOT overwrite org-b/repo-b
    expect((await run({ action: AGENT_SKILLS_ACTION.ADD, source: 'org-a/repo-a', names: ['docx'] })).ok).toBe(true);
    gate = new Promise<void>((r) => { updateFetchStarted = r; });
    pauseUpdateFetch = true;
    const pUpdateSwapped = run({ action: AGENT_SKILLS_ACTION.UPDATE, names: ['docx'] });
    await gate;

    expect((await run({ action: AGENT_SKILLS_ACTION.ADD, source: 'org-b/repo-b', names: ['docx'] })).ok).toBe(true);
    pauseUpdateFetch = false;
    releaseUpdateFetch();

    const resAfterSwap = await pUpdateSwapped;
    expect(resAfterSwap.ok).toBe(false);
    expect(resAfterSwap.output).toContain('skill_update_conflict:docx');
    const lockAfter = JSON.parse(await readFile(join(homeDir, '.agents', '.skill-lock.json'), 'utf8')) as { skills: Record<string, { source?: string }> };
    expect(lockAfter.skills.docx?.source).toBe('org-b/repo-b');
    const skillContent = await readFile(join(homeDir, '.agents', 'skills', 'docx', 'SKILL.md'), 'utf8');
    expect(skillContent).toContain('Version B');

    // Case 3: Re-install from org-a/repo-a (Version A), pause UPDATE (stale Version A), run same-source ADD (Version A-New), resume UPDATE -> must abort with conflict and keep Version A-New!
    repoAContent = 'Version A';
    expect((await run({ action: AGENT_SKILLS_ACTION.ADD, source: 'org-a/repo-a', names: ['docx'] })).ok).toBe(true);
    gate = new Promise<void>((r) => { updateFetchStarted = r; });
    pauseUpdateFetch = true;
    const pUpdateSameSource = run({ action: AGENT_SKILLS_ACTION.UPDATE, names: ['docx'] });
    await gate;

    pauseUpdateFetch = false;
    repoAContent = 'Version A-New';
    expect((await run({ action: AGENT_SKILLS_ACTION.ADD, source: 'org-a/repo-a', names: ['docx'] })).ok).toBe(true);
    releaseUpdateFetch();

    const resAfterSameSource = await pUpdateSameSource;
    expect(resAfterSameSource.ok).toBe(false);
    expect(resAfterSameSource.output).toContain('skill_update_conflict:docx');
    const finalContent = await readFile(join(homeDir, '.agents', 'skills', 'docx', 'SKILL.md'), 'utf8');
    expect(finalContent).toContain('Version A-New');
    expect(finalContent).not.toContain('# Version A\n');
  });
});
