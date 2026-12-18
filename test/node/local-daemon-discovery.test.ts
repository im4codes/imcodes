import type { Dirent } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONTROLLED_NODE_LOCAL_DAEMON_CREDENTIAL_MAX_BYTES } from '../../shared/controlled-node-host-link.js';
import { discoverLocalDaemonServerIds, localUserHomes } from '../../src/node/local-daemon-discovery.js';

let mockReaddir: ((root: unknown) => Promise<Dirent[]>) | null = null;
let mockPosixJoin = false;
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: (...args: Parameters<typeof actual.readdir>) =>
      mockReaddir ? mockReaddir(args[0]) : actual.readdir(...args),
  };
});
vi.mock('node:path', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:path')>();
  return {
    ...actual,
    join: (...segments: string[]) =>
      mockPosixJoin && (segments[0] === '/home' || segments[0] === '/Users')
        ? actual.posix.join(...segments)
        : actual.join(...segments),
  };
});

const roots: string[] = [];

async function home(name: string, credential?: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'imcodes-local-daemon-'));
  roots.push(root);
  const dir = join(root, name);
  await mkdir(join(dir, '.imcodes'), { recursive: true });
  if (credential !== undefined) await writeFile(join(dir, '.imcodes', 'server.json'), credential);
  return dir;
}

function binding(serverId: unknown, workerUrl: string): string {
  return JSON.stringify({ serverId, token: `token-of-${String(serverId)}`, workerUrl, serverName: 'box', boundAt: 1 });
}

afterEach(async () => {
  mockReaddir = null;
  mockPosixJoin = false;
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('local daemon discovery', () => {
  it('returns the id of every daemon bound on this computer, de-duplicated and sorted', async () => {
    // One deployment answers under several domains: vm-124's daemon was bound
    // through a proxy domain and its node through the main one. The server
    // decides which ids are this owner's; discovery must not drop any.
    const homes = [
      await home('k', binding('daemon-k', 'https://im.example')),
      await home('ai', binding('daemon-ai', 'https://im.example/api/bind')),
      await home('other', binding('daemon-elsewhere', 'https://other.example')),
      await home('broken', '{not json'),
      await home('unsafe', binding('../etc/passwd', 'https://im.example')),
      await home('huge', ' '.repeat(CONTROLLED_NODE_LOCAL_DAEMON_CREDENTIAL_MAX_BYTES + 1)),
      await home('none'),
      await home('again', binding('daemon-k', 'https://im.example')),
    ];
    const ids = await discoverLocalDaemonServerIds({ homes });
    expect(ids).toEqual(['daemon-ai', 'daemon-elsewhere', 'daemon-k']);
    // Nothing but ids comes back: a token can never be forwarded from here.
    expect(ids.join(' ')).not.toContain('token');
  });

  it('looks in the system account and user homes of each platform', async () => {
    const dirEntry = (name: string, isDirectory = true): Dirent => ({
      name,
      isDirectory: () => isDirectory,
    }) as Dirent;
    const seenRoots: string[] = [];
    mockPosixJoin = true;
    mockReaddir = async (root) => {
      const rootPath = String(root);
      seenRoots.push(rootPath);
      if (rootPath === '/home') return [dirEntry('alice'), dirEntry('.hidden'), dirEntry('README', false)];
      if (rootPath === '/Users') return [dirEntry('Shared'), dirEntry('bob'), dirEntry('.localized', false)];
      throw new Error(`unexpected readdir root: ${rootPath}`);
    };
    const linux = await localUserHomes('linux');
    expect(linux).toEqual(expect.arrayContaining([homedir(), '/root', '/home/alice']));
    expect(linux.some((path) => path.endsWith('/.hidden') || path.endsWith('/README'))).toBe(false);
    const mac = await localUserHomes('darwin');
    expect(mac).toEqual(expect.arrayContaining([homedir(), '/var/root', '/Users/bob']));
    expect(mac.some((path) => path.endsWith('/Shared') || path.endsWith('/.localized'))).toBe(false);
    expect(seenRoots).toEqual(['/home', '/Users']);
  });
});
