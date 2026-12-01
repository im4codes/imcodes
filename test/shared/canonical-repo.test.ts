import { describe, expect, it } from 'vitest';
import {
  normalizeCanonicalRepoId,
  parseAndNormalizeCanonicalRepoId,
} from '../../shared/canonical-repo.js';

describe('canonical repository ID parsing and normalization', () => {
  it('parses valid HTTPS, HTTP, SSH URLs, SCP remotes, non-default ports, subgroups, IP literals, and canonical keys', () => {
    expect(parseAndNormalizeCanonicalRepoId('https://github.com/acme/api.git')).toBe('github.com/acme/api');
    expect(parseAndNormalizeCanonicalRepoId('  https://GitHub.com/Acme/Api  ')).toBe('github.com/acme/api');
    expect(parseAndNormalizeCanonicalRepoId('https://github.com:443/acme/api.git')).toBe('github.com/acme/api');
    expect(parseAndNormalizeCanonicalRepoId('https://token@github.com/acme/api.git')).toBe('github.com/acme/api');
    expect(parseAndNormalizeCanonicalRepoId('http://git.example.com/org/repo.git')).toBe('git.example.com/org/repo');
    expect(parseAndNormalizeCanonicalRepoId('http://git.example.com:80/org/repo.git')).toBe('git.example.com/org/repo');
    expect(parseAndNormalizeCanonicalRepoId('https://git.corp.com:8443/org/repo.git')).toBe('git.corp.com:8443/org/repo');
    expect(parseAndNormalizeCanonicalRepoId('git@github.com:acme/api.git')).toBe('github.com/acme/api');
    expect(parseAndNormalizeCanonicalRepoId('ssh://git@github.com:22/acme/api.git')).toBe('github.com/acme/api');
    expect(parseAndNormalizeCanonicalRepoId('ssh://git@172.16.253.211:2224/root/imcodes-enterprise.git'))
      .toBe('172.16.253.211:2224/root/imcodes-enterprise');
    expect(parseAndNormalizeCanonicalRepoId('https://gitlab.corp.com/org/team/sub/repo.git'))
      .toBe('gitlab.corp.com/org/team/sub/repo');
    expect(parseAndNormalizeCanonicalRepoId('git@gitlab.corp.com:org/team/sub/repo.git'))
      .toBe('gitlab.corp.com/org/team/sub/repo');
    expect(parseAndNormalizeCanonicalRepoId('https://[::1]/acme/repo.git')).toBe('[::1]/acme/repo');
    expect(parseAndNormalizeCanonicalRepoId('ssh://git@[2001:db8::1]:2224/acme/repo.git'))
      .toBe('[2001:db8::1]:2224/acme/repo');
    expect(parseAndNormalizeCanonicalRepoId('[2001:db8::1]:2224/acme/repo'))
      .toBe('[2001:db8::1]:2224/acme/repo');
    expect(parseAndNormalizeCanonicalRepoId('git@[2001:db8::1]:acme/repo.git'))
      .toBe('[2001:db8::1]/acme/repo');
    expect(parseAndNormalizeCanonicalRepoId('github.com/acme/api')).toBe('github.com/acme/api');
    expect(parseAndNormalizeCanonicalRepoId('github.com/Acme/Api.git')).toBe('github.com/acme/api');
    expect(parseAndNormalizeCanonicalRepoId('172.16.253.211:2224/root/imcodes-enterprise'))
      .toBe('172.16.253.211:2224/root/imcodes-enterprise');
  });

  it('returns null for blank, whitespace, unsupported schemes, local paths, and unparseable repository inputs', () => {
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
      'git@github.com:acme/.git',
      'github.com/acme/.git',
      'https://git.corp.com:99999/org/repo.git',
    ]) {
      expect(parseAndNormalizeCanonicalRepoId(invalid)).toBeNull();
    }
    expect(parseAndNormalizeCanonicalRepoId(null as unknown as string)).toBeNull();
    expect(parseAndNormalizeCanonicalRepoId(undefined as unknown as string)).toBeNull();
  });

  it('preserves normalizeCanonicalRepoId legacy fallback while sharing strict parsing', () => {
    expect(normalizeCanonicalRepoId('https://github.com/Acme/Api.git')).toBe('github.com/acme/api');
    expect(normalizeCanonicalRepoId('custom-local-project')).toBe('custom-local-project');
    expect(normalizeCanonicalRepoId('   ')).toBeUndefined();
  });
});
