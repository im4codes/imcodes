import { describe, expect, it } from 'vitest';
import {
  normalizeCanonicalRepoId,
  parseAndNormalizeCanonicalRepoId,
  parseCanonicalRepositoryKey,
} from '../../shared/canonical-repo.js';
import { buildNamespaceKey } from '../../shared/memory-namespace.js';

describe('canonical repository ID parsing and normalization', () => {
  it('parses valid HTTPS, HTTP, SSH URLs, SCP remotes, non-default ports, subgroups, IP literals, and canonical keys with idempotent round-trip', () => {
    const validCases: Array<[string, string]> = [
      ['https://github.com/acme/api.git', 'github.com/acme/api'],
      ['  https://GitHub.com/Acme/Api  ', 'github.com/acme/api'],
      ['https://github.com/Acme/API.GIT', 'github.com/acme/api'],
      ['https://github.com:443/acme/api.git', 'github.com/acme/api'],
      ['https://token@github.com/acme/api.git', 'github.com/acme/api'],
      ['http://git.example.com/org/repo.git', 'git.example.com/org/repo'],
      ['http://git.example.com:80/org/repo.git', 'git.example.com/org/repo'],
      ['https://git.corp.com:8443/org/repo.git', 'git.corp.com:8443/org/repo'],
      ['https://git.corp.com:08443/org/repo.git', 'git.corp.com:8443/org/repo'],
      ['git.corp.com:08443/org/repo', 'git.corp.com:8443/org/repo'],
      ['git@github.com:acme/api.git', 'github.com/acme/api'],
      ['git@github.com:Acme/API.GIT', 'github.com/acme/api'],
      ['ssh://git@github.com:22/acme/api.git', 'github.com/acme/api'],
      ['ssh://git@172.16.253.211:2224/root/imcodes-enterprise.git', '172.16.253.211:2224/root/imcodes-enterprise'],
      ['https://gitlab.corp.com/org/team/sub/repo.git', 'gitlab.corp.com/org/team/sub/repo'],
      ['git@gitlab.corp.com:org/team/sub/repo.git', 'gitlab.corp.com/org/team/sub/repo'],
      ['https://[::1]/acme/repo.git', '[::1]/acme/repo'],
      ['[::0001]/acme/repo', '[::1]/acme/repo'],
      ['ssh://git@[2001:0db8::1]:22/acme/repo.git', '[2001:db8::1]/acme/repo'],
      ['git@[2001:0db8::1]:acme/repo.git', '[2001:db8::1]/acme/repo'],
      ['[2001:0db8::1]:acme/repo.git', '[2001:db8::1]/acme/repo'],
      ['[2001:0db8::1]/acme/repo', '[2001:db8::1]/acme/repo'],
      ['ssh://git@[2001:db8::1]:02224/acme/repo.git', '[2001:db8::1]:2224/acme/repo'],
      ['[2001:db8::1]:02224/acme/repo', '[2001:db8::1]:2224/acme/repo'],
      ['[2001:db8::1]:2224/acme/repo', '[2001:db8::1]:2224/acme/repo'],
      ['ssh://git@[::ffff:192.0.2.1]:22/acme/repo.git', '[::ffff:c000:201]/acme/repo'],
      ['git@[::ffff:192.0.2.1]:acme/repo.git', '[::ffff:c000:201]/acme/repo'],
      ['[::ffff:192.0.2.1]/acme/repo', '[::ffff:c000:201]/acme/repo'],
      ['ssh://git@[::ffff:192.0.2.1]:2224/acme/repo.git', '[::ffff:c000:201]:2224/acme/repo'],
      ['[::ffff:192.0.2.1]:2224/acme/repo', '[::ffff:c000:201]:2224/acme/repo'],
      ['github.com/acme/api', 'github.com/acme/api'],
      ['github.com/Acme/Api.git', 'github.com/acme/api'],
      ['github.com/Acme/API.GIT', 'github.com/acme/api'],
      ['172.16.253.211:2224/root/imcodes-enterprise', '172.16.253.211:2224/root/imcodes-enterprise'],
    ];

    for (const [input, expected] of validCases) {
      const normalized = parseAndNormalizeCanonicalRepoId(input);
      expect(normalized).toBe(expected);
      expect(parseCanonicalRepositoryKey(normalized!)).not.toBeNull();
      expect(parseAndNormalizeCanonicalRepoId(normalized!)).toBe(normalized);
    }

    // Schemeless canonical key preserves explicit port `:22` while explicit `ssh://...:22` strips default port.
    expect(parseAndNormalizeCanonicalRepoId('[2001:db8::1]:22/acme/repo')).toBe('[2001:db8::1]:22/acme/repo');
    expect(parseAndNormalizeCanonicalRepoId('ssh://git@[2001:db8::1]:022/acme/repo.git')).toBe('[2001:db8::1]/acme/repo');
  });

  it('returns null for blank, whitespace, unsupported schemes, invalid IPv6 literals, extra colons, local paths, and unparseable inputs', () => {
    for (const invalid of [
      '',
      '   ',
      'foo',
      'foo/bar',
      'not a url',
      'https://github.com/acme/my app.git',
      'git@github.com:acme/my app.git',
      'ftp://a/b/c',
      'file:///tmp/acme/repo.git',
      '/tmp/acme/repo.git',
      'https://github.com/only-owner',
      'https://github.com/acme/.git',
      'https://github.com/acme/.GIT',
      'git@github.com:acme/.git',
      'github.com/acme/.git',
      'https://git.corp.com:99999/org/repo.git',
      'git.corp.com:0/org/repo',
      'git@[bad]:org/repo',
      'git@[2001:db8:::1]:org/repo',
      '[2001:db8:::1]:org/repo.git',
      '[2001:db8::1]:99999/org/repo',
      'git@example.com:org/repo:extra',
      'https://example.com/org/repo:extra',
      'https://git.example.org/company/api.git.git',
      'https://git.example.org/company/api.GIT.git',
      'https://git.example.org/company/api.git.GIT',
      'https://git.example.org/company/api.GIT.GIT',
      'git@git.example.org:company/api.git.git',
      'git@git.example.org:company/api.GIT.git',
      'git@git.example.org:company/api.git.GIT',
      '[2001:db8::1]:company/api.git.git',
      '[2001:db8::1]:company/api.GIT.git',
      '[2001:db8::1]:company/api.git.GIT',
      'git.example.org/company/api.git.git',
      'git.example.org/company/api.GIT.git',
      'git.example.org/company/api.git.GIT',
      'git@[::ffff:999.0.2.1]:acme/repo.git',
      '[::ffff:999.0.2.1]/acme/repo',
    ]) {
      expect(parseAndNormalizeCanonicalRepoId(invalid)).toBeNull();
    }
    expect(parseAndNormalizeCanonicalRepoId(null as unknown as string)).toBeNull();
    expect(parseAndNormalizeCanonicalRepoId(undefined as unknown as string)).toBeNull();

    // Verify full 4x4 suffix matrix: single `.git`/`.GIT` normalize equivalently; double suffixes never collide with single suffix.
    for (const [hostPrefix, expected] of [
      ['https://git.example.org/company/', 'git.example.org/company/api'],
      ['git@git.example.org:company/', 'git.example.org/company/api'],
      ['[2001:db8::1]:company/', '[2001:db8::1]/company/api'],
      ['git.example.org/company/', 'git.example.org/company/api'],
    ] as const) {
      expect(parseAndNormalizeCanonicalRepoId(`${hostPrefix}api.git`)).toBe(expected);
      expect(parseAndNormalizeCanonicalRepoId(`${hostPrefix}api.GIT`)).toBe(expected);
      expect(parseAndNormalizeCanonicalRepoId(`${hostPrefix}api.git.git`)).toBeNull();
      expect(parseAndNormalizeCanonicalRepoId(`${hostPrefix}api.GIT.git`)).toBeNull();
      expect(parseAndNormalizeCanonicalRepoId(`${hostPrefix}api.git.GIT`)).toBeNull();
    }
  });

  it('keeps legacy parseCanonicalRepositoryKey, normalizeCanonicalRepoId, and ctxns:v1 keys bit-for-bit stable for existing persisted project IDs', () => {
    expect(parseCanonicalRepositoryKey('[::0001]/acme/repo')).toEqual({
      host: '[::0001]',
      owner: 'acme',
      repo: 'repo',
    });
    expect(normalizeCanonicalRepoId('[::0001]/acme/repo')).toBe('[::0001]/acme/repo');
    expect(normalizeCanonicalRepoId('github.com/acme/Repo.GIT')).toBe('github.com/acme/repo.git');
    expect(normalizeCanonicalRepoId('https://git.example.org/company/api.git.git')).toBe('git.example.org/company/api.git');
    expect(normalizeCanonicalRepoId('https://github.com/Acme/Api.git')).toBe('github.com/acme/api');
    expect(normalizeCanonicalRepoId('custom-local-project')).toBe('custom-local-project');
    expect(normalizeCanonicalRepoId('   ')).toBeUndefined();

    // Persistent ctxns:v1 namespace keys must stay identical to pre-change keys across existing inputs.
    expect(buildNamespaceKey({ scope: 'project', canonicalRepoId: '[::0001]/acme/repo' }))
      .toBe('ctxns%3Av1:project::::%5B%3A%3A0001%5D%2Facme%2Frepo:::default');
    expect(buildNamespaceKey({ scope: 'project', canonicalRepoId: 'github.com/acme/Repo.GIT' }))
      .toBe('ctxns%3Av1:project::::github.com%2Facme%2Frepo.git:::default');
  });
});
