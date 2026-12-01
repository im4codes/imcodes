import { describe, expect, it } from 'vitest';
import {
  normalizeCanonicalRepoId,
  parseAndNormalizeCanonicalRepoId,
  parseCanonicalRepositoryKey,
} from '../../shared/canonical-repo.js';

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
      ['git@github.com:acme/api.git', 'github.com/acme/api'],
      ['git@github.com:Acme/API.GIT', 'github.com/acme/api'],
      ['ssh://git@github.com:22/acme/api.git', 'github.com/acme/api'],
      ['ssh://git@172.16.253.211:2224/root/imcodes-enterprise.git', '172.16.253.211:2224/root/imcodes-enterprise'],
      ['https://gitlab.corp.com/org/team/sub/repo.git', 'gitlab.corp.com/org/team/sub/repo'],
      ['git@gitlab.corp.com:org/team/sub/repo.git', 'gitlab.corp.com/org/team/sub/repo'],
      ['https://[::1]/acme/repo.git', '[::1]/acme/repo'],
      ['ssh://git@[2001:0db8::1]:22/acme/repo.git', '[2001:db8::1]/acme/repo'],
      ['git@[2001:0db8::1]:acme/repo.git', '[2001:db8::1]/acme/repo'],
      ['[2001:0db8::1]:acme/repo.git', '[2001:db8::1]/acme/repo'],
      ['[2001:0db8::1]/acme/repo', '[2001:db8::1]/acme/repo'],
      ['ssh://git@[2001:db8::1]:2224/acme/repo.git', '[2001:db8::1]:2224/acme/repo'],
      ['[2001:db8::1]:2224/acme/repo', '[2001:db8::1]:2224/acme/repo'],
      ['ssh://git@[::ffff:192.0.2.1]:22/acme/repo.git', '[::ffff:c000:201]/acme/repo'],
      ['git@[::ffff:192.0.2.1]:acme/repo.git', '[::ffff:c000:201]/acme/repo'],
      ['[::ffff:192.0.2.1]/acme/repo', '[::ffff:c000:201]/acme/repo'],
      ['ssh://git@[::ffff:192.0.2.1]:2224/acme/repo.git', '[::ffff:c000:201]:2224/acme/repo'],
      ['[::ffff:192.0.2.1]:2224/acme/repo', '[::ffff:c000:201]:2224/acme/repo'],
      ['git@[2001:db8::1]:acme/repo.git', '[2001:db8::1]/acme/repo'],
      ['[2001:db8::1]:org/repo.git', '[2001:db8::1]/org/repo'],
      ['[2001:db8::1]:Org/Repo.GIT', '[2001:db8::1]/org/repo'],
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
      'git@[bad]:org/repo',
      'git@[2001:db8:::1]:org/repo',
      '[2001:db8:::1]:org/repo.git',
      '[2001:db8::1]:99999/org/repo',
      'git@example.com:org/repo:extra',
      'https://example.com/org/repo:extra',
      'https://git.example.org/company/api.git.git',
      'git@[::ffff:999.0.2.1]:acme/repo.git',
      '[::ffff:999.0.2.1]/acme/repo',
    ]) {
      expect(parseAndNormalizeCanonicalRepoId(invalid)).toBeNull();
    }
    expect(parseAndNormalizeCanonicalRepoId(null as unknown as string)).toBeNull();
    expect(parseAndNormalizeCanonicalRepoId(undefined as unknown as string)).toBeNull();
  });

  it('preserves normalizeCanonicalRepoId baseline remote formatting and fallback while sharing IPv6 canonicalization', () => {
    expect(normalizeCanonicalRepoId('https://github.com/Acme/Api.git')).toBe('github.com/acme/api');
    expect(normalizeCanonicalRepoId('https://git.example.org/company/api.git.git')).toBe('git.example.org/company/api.git');
    expect(normalizeCanonicalRepoId('[2001:db8::1]:org/repo.git')).toBe('[2001:db8::1]/org/repo');
    expect(normalizeCanonicalRepoId('git@[2001:0db8::1]:acme/repo.git')).toBe('[2001:db8::1]/acme/repo');
    expect(normalizeCanonicalRepoId('git@[::ffff:192.0.2.1]:acme/repo.git')).toBe('[::ffff:c000:201]/acme/repo');
    expect(normalizeCanonicalRepoId('[::ffff:192.0.2.1]/acme/repo')).toBe('[::ffff:c000:201]/acme/repo');
    expect(normalizeCanonicalRepoId('custom-local-project')).toBe('custom-local-project');
    expect(normalizeCanonicalRepoId('   ')).toBeUndefined();
  });
});
