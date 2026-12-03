import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { lstat, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CONTROLLED_NODE_PUBLIC_IDENTITY_FILE,
  parseControlledNodePublicIdentity,
} from '../../shared/controlled-node-identity.js';
import {
  defaultPublicIdentityCandidatePaths,
  defaultPublicIdentityPath,
  hasPendingPublicIdentitySync,
  loadCredential,
  persistCredential,
  persistPublicIdentity,
  readPublicIdentity,
  removePublicIdentity,
  syncPublicIdentityProjection,
  clearPendingPublicIdentitySyncForTests,
} from '../../src/node/enrollment.js';
import {
  windowsPublicReadableDirAclCommands,
  windowsPublicReadableFileAclCommands,
} from '../../src/node/installer.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';

const isWin = process.platform === 'win32';

describe('controlled-node public-identity schema', () => {
  it('accepts valid public identity and strips secret/extra properties', () => {
    const parsed = parseControlledNodePublicIdentity({
      version: 1,
      nodeId: '1234567890',
      serverUrl: 'https://im.example/some/path',
      token: 'secret-should-be-stripped',
      serverId: 'srv-secret',
    });
    expect(parsed).toEqual({
      version: 1,
      nodeId: '1234567890',
      serverUrl: 'https://im.example',
    });
    expect(Object.keys(parsed!)).toEqual(['version', 'nodeId', 'serverUrl']);
  });

  it('rejects non-v1, invalid nodeId, invalid/non-http serverUrl, and non-objects', () => {
    expect(parseControlledNodePublicIdentity(null)).toBeNull();
    expect(parseControlledNodePublicIdentity('123')).toBeNull();
    expect(parseControlledNodePublicIdentity({ version: 2, nodeId: '1234567890', serverUrl: 'https://im.example' })).toBeNull();
    expect(parseControlledNodePublicIdentity({ version: 1, nodeId: 'bad', serverUrl: 'https://im.example' })).toBeNull();
    expect(parseControlledNodePublicIdentity({ version: 1, nodeId: '1234567890', serverUrl: 'ftp://im.example' })).toBeNull();
    expect(parseControlledNodePublicIdentity({ version: 1, nodeId: '1234567890', serverUrl: 'not-a-url' })).toBeNull();
  });
});

describe.skipIf(isWin)('public-identity persistence & credential isolation (POSIX)', () => {
  let dir: string;
  let credPath: string;
  let pubPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'imcodes-pubid-'));
    credPath = join(dir, 'nested', 'credential.json');
    pubPath = defaultPublicIdentityPath(credPath);
  });

  afterEach(async () => {
    clearPendingPublicIdentitySyncForTests();
    await rm(dir, { recursive: true, force: true });
  });

  it('writes public-identity.json alongside credential.json without weakening credential/dir ACL or leaking tokens', async () => {
    expect(pubPath.endsWith(`/${CONTROLLED_NODE_PUBLIC_IDENTITY_FILE}`)).toBe(true);
    await persistCredential(
      {
        serverId: 'srv-1',
        token: 'super-secret-token',
        serverUrl: 'https://im.example/api',
        nodeRole: NODE_ROLE.CONTROLLED,
        nodeId: '1234567890',
      },
      credPath,
    );

    const parentMode = (await stat(join(dir, 'nested'))).mode & 0o777;
    const credMode = (await stat(credPath)).mode & 0o777;
    const pubMode = (await stat(pubPath)).mode & 0o777;
    expect(parentMode).toBe(0o700);
    expect(credMode).toBe(0o600);
    expect(pubMode).toBe(0o644);

    const rawPub = await readFile(pubPath, 'utf8');
    expect(rawPub).not.toContain('super-secret-token');
    expect(rawPub).not.toContain('srv-1');
    expect(await readPublicIdentity(pubPath)).toEqual({
      version: 1,
      nodeId: '1234567890',
      serverUrl: 'https://im.example',
    });
    expect(await loadCredential(credPath)).toMatchObject({ nodeId: '1234567890', serverId: 'srv-1' });
  });

  it('removes stale public-identity.json when credential has no controlled nodeId (e.g. host daemon)', async () => {
    await persistCredential(
      {
        serverId: 'srv-1',
        token: 't1',
        serverUrl: 'https://im.example',
        nodeRole: NODE_ROLE.CONTROLLED,
        nodeId: '1234567890',
      },
      credPath,
    );
    expect(await readPublicIdentity(pubPath)).not.toBeNull();

    await persistCredential(
      {
        serverId: 'srv-host',
        token: 't2',
        serverUrl: 'https://im.example',
        nodeRole: NODE_ROLE.HOST,
      },
      credPath,
    );
    expect(await readPublicIdentity(pubPath)).toBeNull();
    await expect(lstat(pubPath)).rejects.toThrow();
  });

  it('refuses symlink and invalid/oversized payloads on public-identity read and write', async () => {
    const real = join(dir, 'real-pub.json');
    await writeFile(real, JSON.stringify({ version: 1, nodeId: '1234567890', serverUrl: 'https://im.example' }), { mode: 0o644 });
    const link = join(dir, 'pub-link.json');
    await symlink(real, link);

    await expect(readPublicIdentity(link)).resolves.toBeNull();
    await expect(persistPublicIdentity({ nodeId: '1234567890', serverUrl: 'https://im.example' }, link))
      .rejects.toThrow(/symlink/);

    const oversized = join(dir, 'oversized.json');
    await writeFile(oversized, JSON.stringify({ version: 1, nodeId: '1234567890', serverUrl: 'https://im.example', pad: 'x'.repeat(20_000) }));
    await expect(readPublicIdentity(oversized)).resolves.toBeNull();

    const invalid = join(dir, 'invalid.json');
    await writeFile(invalid, '{not-json');
    await expect(readPublicIdentity(invalid)).resolves.toBeNull();

    await removePublicIdentity(oversized);
    await expect(lstat(oversized)).rejects.toThrow();
  });

  it('commits authoritative credential even when public-identity projection fails, and clears pending state on recovery', async () => {
    const targetDir = join(dir, 'outside');
    await writeFile(join(dir, 'outside-file'), 'placeholder');
    await mkdtemp(join(dir, 'nested-'));
    // Force symlink refusal on pubPath so persistCredential's best-effort projection rejects.
    const symlinkTarget = join(dir, 'outside-file');
    const nestedCred = join(dir, 'nested', 'credential.json');
    const nestedPub = defaultPublicIdentityPath(nestedCred);
    await persistCredential(
      {
        serverId: 'srv-initial',
        token: 'tok-initial',
        serverUrl: 'https://a.example',
        nodeRole: NODE_ROLE.HOST,
      },
      nestedCred,
    );
    await symlink(symlinkTarget, nestedPub);

    await persistCredential(
      {
        serverId: 'srv-ctrl',
        token: 'tok-ctrl',
        serverUrl: 'https://a.example',
        nodeRole: NODE_ROLE.CONTROLLED,
        nodeId: '1234567890',
      },
      nestedCred,
    );

    const committed = await loadCredential(nestedCred);
    expect(committed).toMatchObject({ serverId: 'srv-ctrl', token: 'tok-ctrl', nodeId: '1234567890' });
    expect(hasPendingPublicIdentitySync(nestedCred)).toBe(true);

    await rm(nestedPub, { force: true });
    const recovered = await syncPublicIdentityProjection(
      { nodeId: '1234567890', serverUrl: 'https://a.example' },
      nestedCred,
    );
    expect(recovered.ok).toBe(true);
    expect(recovered.dirty).toBe(false);
    expect(hasPendingPublicIdentitySync(nestedCred)).toBe(false);
    expect(await readPublicIdentity(nestedPub)).toEqual({
      version: 1,
      nodeId: '1234567890',
      serverUrl: 'https://a.example',
    });
  });

  it('invalidates stale mirror identity on origin switch when mirror write fails and converges cleanly on retry', async () => {
    const mirrorPath = join(dir, 'mirror', 'public-identity.json');
    await syncPublicIdentityProjection(
      { nodeId: '1111111111', serverUrl: 'https://old.example' },
      credPath,
      { mirrorPath },
    );
    expect(await readPublicIdentity(mirrorPath)).toEqual({
      version: 1,
      nodeId: '1111111111',
      serverUrl: 'https://old.example',
    });

    const partial = await syncPublicIdentityProjection(
      { nodeId: '2222222222', serverUrl: 'https://new.example' },
      credPath,
      {
        mirrorPath,
        writeTarget: async (targetPath, payload, dirMode, opts) => {
          if (targetPath === mirrorPath) throw new Error('EACCES');
          await persistPublicIdentity(payload, targetPath, dirMode, opts);
        },
      },
    );
    expect(partial.ok).toBe(false);
    expect(partial.dirty).toBe(true);
    expect(hasPendingPublicIdentitySync(credPath)).toBe(true);
    expect(await readPublicIdentity(pubPath)).toEqual({
      version: 1,
      nodeId: '2222222222',
      serverUrl: 'https://new.example',
    });
    expect(await readPublicIdentity(mirrorPath)).toBeNull();

    const healed = await syncPublicIdentityProjection(
      { nodeId: '2222222222', serverUrl: 'https://new.example' },
      credPath,
      { mirrorPath },
    );
    expect(healed.ok).toBe(true);
    expect(healed.dirty).toBe(false);
    expect(hasPendingPublicIdentitySync(credPath)).toBe(false);
    expect(await readPublicIdentity(mirrorPath)).toEqual({
      version: 1,
      nodeId: '2222222222',
      serverUrl: 'https://new.example',
    });
  });
});

describe('public-identity candidate paths & Windows ACL helpers', () => {
  it('resolves platform candidate paths cleanly without falling back to secrets', () => {
    expect(defaultPublicIdentityCandidatePaths('darwin')).toEqual([
      '/Library/Application Support/imcodes/public-identity.json',
      '/Library/Application Support/imcodes-node/public-identity.json',
    ]);
    expect(defaultPublicIdentityCandidatePaths('win32', { ProgramData: 'D:\\ProgramData' })).toEqual([
      'D:\\ProgramData\\imcodes\\public-identity.json',
      'C:\\ProgramData\\imcodes-node\\public-identity.json',
    ]);
    expect(defaultPublicIdentityCandidatePaths('linux')).toEqual([
      '/var/lib/imcodes-node/public-identity.json',
    ]);
  });

  it('builds Windows ACL commands granting Authenticated Users read-only access on mirror path', () => {
    const fileCmds = windowsPublicReadableFileAclCommands('C:\\ProgramData\\imcodes\\public-identity.json');
    expect(fileCmds.some((c) => c.join(' ').includes('*S-1-5-11:R'))).toBe(true);
    expect(fileCmds.some((c) => c.join(' ').includes('*S-1-5-18:F'))).toBe(true);
    const dirCmds = windowsPublicReadableDirAclCommands('C:\\ProgramData\\imcodes');
    expect(dirCmds.some((c) => c.join(' ').includes('*S-1-5-11:(OI)(CI)RX'))).toBe(true);
    expect(dirCmds.some((c) => c.join(' ').includes('*S-1-5-18:(OI)(CI)F'))).toBe(true);
  });
});
