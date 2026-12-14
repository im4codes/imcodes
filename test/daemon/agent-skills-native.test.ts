import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as zlib from 'node:zlib';
import { deflateRawSync, gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AGENT_SKILLS_ACTION,
  AGENT_SKILLS_ERROR,
  AGENT_SKILLS_GITHUB_ARCHIVE_MIRROR_ENV,
} from '../../shared/agent-skills.js';
import { INSTALLER_MIRROR_NPM_REGISTRY } from '../../shared/installer-contract.js';
import {
  createAgentSkillsCliRunner,
  createAgentSkillsRunner,
  listAgentSkills,
} from '../../src/daemon/agent-skills.js';
import {
  assertSafeRemoteHttpsUrl,
  buildGitHubArchiveCandidates,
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
    const concurrent = await run({ action: AGENT_SKILLS_ACTION.UPDATE });
    expect(concurrent).toMatchObject({ ok: false, error: AGENT_SKILLS_ERROR.BUSY });
    resolveDownload();

    const firstRes = await first;
    expect(firstRes.ok).toBe(true);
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
});
