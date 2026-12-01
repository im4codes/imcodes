import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  GitOriginRepositoryIdentityService,
  parseCanonicalRepositoryKey,
} from '../../src/agent/repository-identity-service.js';
import { __clearSshEndpointCacheForTests } from '../../src/repo/detector.js';
import { setRepoExecFile } from '../../src/repo/repo-exec.js';
import { normalizeCanonicalRepoId } from '../../shared/memory-namespace.js';
import { parseRemoteUrl } from '../../shared/canonical-repo.js';

const execFileAsync = promisify(execFile);

afterEach(() => {
  setRepoExecFile(null);
  __clearSshEndpointCacheForTests();
});

describe('GitOriginRepositoryIdentityService', () => {
  const service = new GitOriginRepositoryIdentityService({
    resolveSshEndpoint: (alias) => {
      if (alias === 'github.com') return { hostname: 'github.com', port: '22' };
      if (alias === '10.20.30.211') return { hostname: '10.20.30.211', port: '22' };
      if (alias === 'corp-gitlab-alias') return { hostname: 'gitlab.corp.com', port: '2222' };
      if (alias === 'git.corp.com') return { hostname: 'git.corp.com', port: '22' };
      return null;
    },
  });

  it('normalizes SSH and HTTPS origins to the same canonical key', () => {
    const httpsIdentity = service.resolve({ originUrl: 'https://github.com/acme/repo.git' });
    const sshIdentity = service.resolve({ originUrl: 'git@github.com:acme/repo.git' });

    expect(httpsIdentity).toMatchObject({
      kind: 'git-origin',
      key: 'github.com/acme/repo',
    });
    expect(sshIdentity).toMatchObject({
      kind: 'git-origin',
      key: 'github.com/acme/repo',
    });
  });

  it('normalizes self-hosted GitLab ssh:// remotes while preserving non-default ports and multi-level subgroups', () => {
    const identity = service.resolve({
      originUrl: 'ssh://git@10.20.30.211:2224/Hermit/ai_purchase2.git',
    });

    expect(identity).toMatchObject({
      kind: 'git-origin',
      key: '10.20.30.211:2224/hermit/ai_purchase2',
      host: '10.20.30.211:2224',
      owner: 'hermit',
      repo: 'ai_purchase2',
    });

    const httpsCustomPort = service.resolve({
      originUrl: 'https://git.corp.com:8443/Group/Sub1/Sub2/Repo.git',
    });
    const httpsDefaultPort = service.resolve({
      originUrl: 'https://git.corp.com:443/Group/Sub1/Sub2/Repo.git',
    });
    const sshOtherPort = service.resolve({
      originUrl: 'ssh://git@git.corp.com:2223/Group/Sub1/Sub2/Repo.git',
    });
    const sshDefaultPort = service.resolve({
      originUrl: 'ssh://git@git.corp.com:22/Group/Sub1/Sub2/Repo.git',
    });

    expect(httpsCustomPort.key).toBe('git.corp.com:8443/group/sub1/sub2/repo');
    expect(httpsDefaultPort.key).toBe('git.corp.com/group/sub1/sub2/repo');
    expect(sshOtherPort.key).toBe('git.corp.com:2223/group/sub1/sub2/repo');
    expect(sshDefaultPort.key).toBe('git.corp.com/group/sub1/sub2/repo');
    expect(httpsCustomPort.key).not.toBe(httpsDefaultPort.key);
    expect(httpsCustomPort.key).not.toBe(sshOtherPort.key);
    expect(httpsDefaultPort.key).toBe(sshDefaultPort.key);

    expect(parseCanonicalRepositoryKey('gitlab.corp.com:2222/org/sub/repo')).toEqual({
      host: 'gitlab.corp.com:2222',
      owner: 'org/sub',
      repo: 'repo',
    });
    expect(parseCanonicalRepositoryKey('git@corp-gitlab-alias:org/sub/repo')).toBeNull();
    expect(parseCanonicalRepositoryKey('https://gitlab.corp.com/org/sub/repo.git')).toBeNull();
    expect(parseCanonicalRepositoryKey('github.com/acme/repo')).toEqual({
      host: 'github.com',
      owner: 'acme',
      repo: 'repo',
    });
    const resolved = service.resolve({ originUrl: 'git@corp-gitlab-alias:org/sub/repo.git' });
    expect(resolved).toMatchObject({
      kind: 'git-origin',
      key: 'gitlab.corp.com:2222/org/sub/repo',
      host: 'gitlab.corp.com:2222',
      owner: 'org/sub',
      repo: 'repo',
    });
  });

  it('falls back to a stable local identity when origin is missing', () => {
    const a = service.resolve({ cwd: '/tmp/project-a' });
    const b = service.resolve({ cwd: '/tmp/project-a' });
    const c = service.resolve({ cwd: '/tmp/project-b' });

    expect(a.kind).toBe('local-fallback');
    expect(a.key).toBe(b.key);
    expect(a.key).not.toBe(c.key);
  });

  it('does not preserve continuity automatically across host changes', () => {
    const github = service.resolve({ originUrl: 'https://github.com/acme/repo.git' });
    const gitlab = service.resolve({ originUrl: 'https://gitlab.com/acme/repo.git' });

    expect(github.key).not.toBe(gitlab.key);
  });

  it('builds raw-origin aliases only for canonical git origins', () => {
    const alias = service.buildAlias('git@github.com:acme/repo.git');
    expect(alias).toEqual({
      aliasKey: 'git@github.com:acme/repo.git',
      canonicalKey: 'github.com/acme/repo',
      reason: 'ssh-https-equivalent',
      resolvedAliasHost: 'github.com',
    });
  });

  it('resolves multi-level SSH alias endpoints asynchronously without blocking sync cold paths', async () => {
    const asyncSpy = vi.fn(async (alias: string) => (
      alias === 'gitlab-custom' ? { hostname: '10.20.30.211', port: '2222' } : null
    ));
    const asyncSvc = new GitOriginRepositoryIdentityService({
      resolveSshEndpointAsync: asyncSpy,
    });
    // Unverified cold sync alias MUST be isolated and never claim ssh-https-equivalent.
    const syncUnresolved = asyncSvc.resolve({ originUrl: 'git@gitlab-custom:org/sub/repo.git' });
    expect(syncUnresolved.sshVerified).toBe(false);
    expect(syncUnresolved.key).not.toBe('gitlab-custom/org/sub/repo');
    expect(syncUnresolved.key).toMatch(/^ssh-unverified-[0-9a-f]+\.gitlab-custom\/org\/sub\/repo$/);
    expect(asyncSvc.buildAlias('git@gitlab-custom:org/sub/repo.git')).toBeNull();
    expect(asyncSpy).not.toHaveBeenCalled();

    const resolved = await asyncSvc.resolveAsync({ originUrl: 'git@gitlab-custom:org/sub/repo.git' });
    expect(resolved.sshVerified).toBe(true);
    expect(resolved.key).toBe('10.20.30.211:2222/org/sub/repo');
    const alias = await asyncSvc.buildAliasAsync('git@gitlab-custom:org/sub/repo.git');
    expect(alias).toEqual({
      aliasKey: 'git@gitlab-custom:org/sub/repo.git',
      canonicalKey: '10.20.30.211:2222/org/sub/repo',
      reason: 'ssh-https-equivalent',
      resolvedAliasHost: '10.20.30.211:2222',
    });

    const resolvedSamePort = await asyncSvc.resolveAsync({ originUrl: 'ssh://git@gitlab-custom:2222/org/sub/repo.git' });
    expect(resolvedSamePort.key).toBe('10.20.30.211:2222/org/sub/repo');

    const resolvedConflictPort = await asyncSvc.resolveAsync({ originUrl: 'ssh://git@gitlab-custom:2223/org/sub/repo.git' });
    expect(resolvedConflictPort.key).toBe('10.20.30.211:2223/org/sub/repo');
    expect(resolvedConflictPort.key).not.toBe(resolvedSamePort.key);
  });

  it('distinguishes real SSH users on the same alias and isolates failed lookups instead of defaulting to port 22', async () => {
    const root = await mkdtemp(join(tmpdir(), 'imcodes-id-ssh-users-'));
    const cfgPath = join(root, 'ssh_config');
    try {
      await writeFile(
        cfgPath,
        [
          'Match host corp-alias user alice',
          '  HostName 10.20.30.211',
          '  Port 2222',
          '',
          'Host corp-alias',
          '  HostName 10.20.30.211',
          '  Port 22',
          '',
        ].join('\n'),
      );
      setRepoExecFile({
        offMain: ((file: string, args: readonly string[], opts?: unknown) =>
          execFileAsync(file, file === 'ssh' ? ['-F', cfgPath, ...args] : [...args], opts as never)
        ) as never,
        offMainIdempotent: ((file: string, args: readonly string[], opts?: unknown) =>
          execFileAsync(file, file === 'ssh' ? ['-F', cfgPath, ...args] : [...args], opts as never)
        ) as never,
      });

      const realSvc = new GitOriginRepositoryIdentityService();
      const aliceResolved = await realSvc.resolveAsync({ originUrl: 'ssh://alice@corp-alias/group/sub/repo.git' });
      const bobResolved = await realSvc.resolveAsync({ originUrl: 'ssh://bob@corp-alias/group/sub/repo.git' });
      const userlessScp = await realSvc.resolveAsync({ originUrl: 'corp-alias:group/sub/repo.git' });
      expect(aliceResolved).toMatchObject({
        key: '10.20.30.211:2222/group/sub/repo',
        sshVerified: true,
      });
      expect(bobResolved).toMatchObject({
        key: '10.20.30.211/group/sub/repo',
        sshVerified: true,
      });
      expect(aliceResolved.key).not.toBe(bobResolved.key);
      // Userless SCP runs ssh -G corp-alias (current OS user !== alice -> Port 22)
      expect(userlessScp.sshVerified).toBe(true);
      expect(userlessScp.key).toBe('10.20.30.211/group/sub/repo');
    } finally {
      await rm(root, { recursive: true, force: true });
    }

    // When ssh -G fails, isolate by user + alias + explicitPort and refuse auto-equivalence.
    const failingSvc = new GitOriginRepositoryIdentityService({
      resolveSshEndpointAsync: async () => ({ hostname: 'corp-alias', port: '22', verified: false }),
    });
    const failedAlice = await failingSvc.resolveAsync({ originUrl: 'alice@corp-alias:group/sub/repo.git' });
    const failedBob = await failingSvc.resolveAsync({ originUrl: 'bob@corp-alias:group/sub/repo.git' });
    const httpsTarget = failingSvc.resolve({ originUrl: 'https://corp-alias/group/sub/repo.git' });
    expect(failedAlice.sshVerified).toBe(false);
    expect(failedBob.sshVerified).toBe(false);
    expect(failedAlice.key).not.toBe(failedBob.key);
    expect(failedAlice.key).not.toBe(httpsTarget.key);
    expect(failedBob.key).not.toBe(httpsTarget.key);
    expect(await failingSvc.buildAliasAsync('alice@corp-alias:group/sub/repo.git')).toBeNull();
  });

  it('produces identical canonical keys across shared, detector, identity service, and memory-namespace callers', async () => {
    const prodSvc = new GitOriginRepositoryIdentityService({
      resolveSshEndpointAsync: async (alias) => {
        if (alias === 'mirror') return { hostname: 'mirror', port: '22', verified: true };
        if (alias === '10.20.30.211') return { hostname: '10.20.30.211', port: '22', verified: true };
        return null;
      },
    });
    const inputs = [
      { raw: 'mirror:group/sub/repo.git', expected: 'mirror/group/sub/repo' },
      { raw: 'alice@mirror:group/sub/repo.git', expected: 'mirror/group/sub/repo' },
      { raw: 'ssh://git@10.20.30.211:2224/group/sub/repo.git', expected: '10.20.30.211:2224/group/sub/repo' },
      { raw: 'https://github.com/Acme/Repo.git', expected: 'github.com/acme/repo' },
    ];
    for (const { raw, expected } of inputs) {
      const parsed = parseRemoteUrl(raw)!;
      expect(`${parsed.host}/${parsed.owner}/${parsed.repo}`.toLowerCase()).toBe(expected);
      expect(normalizeCanonicalRepoId(raw)).toBe(expected);
      expect((await prodSvc.resolveAsync({ originUrl: raw })).key).toBe(expected);
    }
    expect(normalizeCanonicalRepoId('10.20.30.211:2224/group/sub/repo')).toBe('10.20.30.211:2224/group/sub/repo');
    expect(normalizeCanonicalRepoId('github.com/Acme/Repo')).toBe('github.com/acme/repo');
  });

  it('isolates cold unverified public domains and explicit-port IPs and follows rewritten OpenSSH HostName/Port', async () => {
    const coldDefaultSvc = new GitOriginRepositoryIdentityService();
    // Without verified SSH resolution, even github.com and explicit-port IP literals MUST isolate on cold sync paths.
    const coldPublic = coldDefaultSvc.resolve({ originUrl: 'git@github.com:acme/repo.git' });
    const coldIpPort = coldDefaultSvc.resolve({ originUrl: 'ssh://git@10.20.30.211:2224/Hermit/ai_purchase2.git' });
    expect(coldPublic.sshVerified).toBe(false);
    expect(coldPublic.key).toMatch(/^ssh-unverified-[0-9a-f]+\.github\.com\/acme\/repo$/);
    expect(coldIpPort.sshVerified).toBe(false);
    expect(coldIpPort.key).toMatch(/^ssh-unverified-[0-9a-f]+\.10\.20\.30\.211:2224\/hermit\/ai_purchase2$/);
    expect(coldDefaultSvc.buildAlias('git@github.com:acme/repo.git')).toBeNull();
    expect(coldDefaultSvc.buildAlias('ssh://git@10.20.30.211:2224/Hermit/ai_purchase2.git')).toBeNull();

    // Resolver missing port field when URL has no explicit port MUST isolate as unverified instead of defaulting to 22.
    const noPortSvc = new GitOriginRepositoryIdentityService({
      resolveSshEndpointAsync: async () => ({ hostname: 'github.com' }),
    });
    const missingPortRes = await noPortSvc.resolveAsync({ originUrl: 'git@github.com:acme/repo.git' });
    expect(missingPortRes.sshVerified).toBe(false);
    expect(await noPortSvc.buildAliasAsync('git@github.com:acme/repo.git')).toBeNull();

    // Real OpenSSH ssh -G rewriting github.com and an explicit-port IP literal via HostName/Port:
    const root = await mkdtemp(join(tmpdir(), 'imcodes-id-ssh-rewrite-'));
    const cfgPath = join(root, 'ssh_config');
    try {
      await writeFile(
        cfgPath,
        [
          'Host github.com',
          '  HostName ssh.github.com',
          '  Port 443',
          '',
          'Host 10.20.30.211',
          '  HostName 10.99.99.99',
          '  Port 22',
          '',
        ].join('\n'),
      );
      setRepoExecFile({
        offMain: ((file: string, args: readonly string[], opts?: unknown) =>
          execFileAsync(file, file === 'ssh' ? ['-F', cfgPath, ...args] : [...args], opts as never)
        ) as never,
        offMainIdempotent: ((file: string, args: readonly string[], opts?: unknown) =>
          execFileAsync(file, file === 'ssh' ? ['-F', cfgPath, ...args] : [...args], opts as never)
        ) as never,
      });

      const realSvc = new GitOriginRepositoryIdentityService();
      const rewrittenGithub = await realSvc.resolveAsync({ originUrl: 'git@github.com:acme/repo.git' });
      const rewrittenIpPort = await realSvc.resolveAsync({ originUrl: 'ssh://git@10.20.30.211:2224/Hermit/ai_purchase2.git' });
      expect(rewrittenGithub).toMatchObject({
        key: 'ssh.github.com:443/acme/repo',
        host: 'ssh.github.com:443',
        sshVerified: true,
      });
      expect(rewrittenIpPort).toMatchObject({
        key: '10.99.99.99:2224/hermit/ai_purchase2',
        host: '10.99.99.99:2224',
        sshVerified: true,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('handles malformed percent-encoding in remote URLs safely without throwing URIError', async () => {
    const { parseRemoteTarget } = await import('../../shared/canonical-repo.js');
    expect(() => parseRemoteTarget('ssh://%ZZ@host/acme/repo.git')).not.toThrow();
    expect(parseRemoteTarget('ssh://%ZZ@host/acme/repo.git')).toBeNull();
    expect(parseRemoteUrl('ssh://%ZZ@host/acme/repo.git')).toBeNull();
    expect(parseRemoteTarget('https://%ZZ@github.com/acme/repo.git')).toMatchObject({
      protocol: 'https',
      host: 'github.com',
      owner: 'acme',
      repo: 'repo',
    });

    const svc = new GitOriginRepositoryIdentityService();
    const malformedSshSync = svc.resolve({ originUrl: 'ssh://%ZZ@host/acme/repo.git', cwd: '/tmp/malformed-repo' });
    const malformedSshAsync = await svc.resolveAsync({ originUrl: 'ssh://%ZZ@host/acme/repo.git', cwd: '/tmp/malformed-repo' });
    expect(malformedSshSync.kind).toBe('local-fallback');
    expect(malformedSshAsync.kind).toBe('local-fallback');
    expect(svc.resolve({ originUrl: 'https://%ZZ@github.com/acme/repo.git' }).key).toBe('github.com/acme/repo');
  });

  it('rejects explicit :0 and invalid ports even when trusted SSH endpoint returns default port 22', async () => {
    const { parseRemoteTarget } = await import('../../shared/canonical-repo.js');
    expect(parseRemoteTarget('ssh://git@example.test:0/acme/repo.git')).toBeNull();
    expect(parseRemoteTarget('https://example.test:0/acme/repo.git')).toBeNull();
    expect(parseCanonicalRepositoryKey('example.test:0/acme/repo')).toBeNull();
    expect(parseCanonicalRepositoryKey('example.test:65536/acme/repo')).toBeNull();
    expect(parseCanonicalRepositoryKey('example.test:2222/acme/repo')).toEqual({
      host: 'example.test:2222',
      owner: 'acme',
      repo: 'repo',
    });

    const trustedDefault22 = new GitOriginRepositoryIdentityService({
      resolveSshEndpointAsync: async (alias) => (
        alias === 'example.test' ? { hostname: 'example.test', port: '22', verified: true } : null
      ),
    });
    // Explicit :0 MUST fail closed (never emit example.test:0/acme/repo or sshVerified=true)
    const zeroPortRes = await trustedDefault22.resolveAsync({
      originUrl: 'ssh://git@example.test:0/acme/repo.git',
      cwd: '/tmp/zero-port',
    });
    expect(zeroPortRes.kind).toBe('local-fallback');
    expect(zeroPortRes.sshVerified).toBeUndefined();
    expect(await trustedDefault22.buildAliasAsync('ssh://git@example.test:0/acme/repo.git')).toBeNull();

    // Valid explicit port still overrides trusted default 22, and omitted port still uses trusted 22.
    expect(await trustedDefault22.resolveAsync({ originUrl: 'ssh://git@example.test:2222/acme/repo.git' })).toMatchObject({
      kind: 'git-origin',
      key: 'example.test:2222/acme/repo',
      sshVerified: true,
    });
    expect(await trustedDefault22.resolveAsync({ originUrl: 'git@example.test:acme/repo.git' })).toMatchObject({
      kind: 'git-origin',
      key: 'example.test/acme/repo',
      sshVerified: true,
    });
  });

  it('builds explicit migration aliases for host changes only when repo identity still matches', () => {
    const alias = service.buildExplicitMigrationAlias(
      'gitlab.corp.com/org/sub/repo',
      'https://gitlab-new.corp.com:8443/org/sub/repo.git',
    );

    expect(alias).toEqual({
      aliasKey: 'https://gitlab-new.corp.com:8443/org/sub/repo.git',
      canonicalKey: 'gitlab.corp.com/org/sub/repo',
      reason: 'explicit-migration',
    });
    expect(
      service.buildExplicitMigrationAlias('gitlab.corp.com/org/sub/repo', 'https://gitlab-new.corp.com/org/other/repo.git'),
    ).toBeNull();
  });

  it('does not build aliases automatically for unrelated repositories', () => {
    expect(
      service.buildExplicitMigrationAlias('github.com/acme/repo', 'https://github.com/acme/other.git'),
    ).toBeNull();
  });
});
