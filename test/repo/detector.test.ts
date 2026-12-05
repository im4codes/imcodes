import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import {
  detectRepo,
  parseRemoteUrl,
  parseRemoteTarget,
  parseRemotes,
  parseSshGConfigOutput,
  resolveSSHHostEndpoint,
  resolveSSHHostEndpointSync,
  __clearSshEndpointCacheForTests,
  compareSemver,
  extractVersion,
  __clearDetectRepoCacheForTests,
} from '../../src/repo/detector.js';
import { setRepoExecFile } from '../../src/repo/repo-exec.js';
import { __resetRepoGenerationsForTests } from '../../src/repo/generation.js';

const execFileAsync = promisify(execFile);

beforeEach(() => {
  __clearDetectRepoCacheForTests();
  __clearSshEndpointCacheForTests();
  __resetRepoGenerationsForTests();
});

afterEach(() => {
  setRepoExecFile(null);
});

describe('parseRemoteUrl', () => {
  it('parses HTTPS github URL', () => {
    const result = parseRemoteUrl('https://github.com/acme/repo.git');
    expect(result).toEqual({ host: 'github.com', owner: 'acme', repo: 'repo' });
  });

  it('parses HTTPS github URL without .git suffix', () => {
    const result = parseRemoteUrl('https://github.com/acme/repo');
    expect(result).toEqual({ host: 'github.com', owner: 'acme', repo: 'repo' });
  });

  it('parses SSH github URL', () => {
    const result = parseRemoteUrl('git@github.com:acme/repo.git');
    expect(result).toEqual({ host: 'github.com', owner: 'acme', repo: 'repo' });
  });

  it('parses SSH gitlab URL', () => {
    const result = parseRemoteUrl('git@gitlab.com:org/project.git');
    expect(result).toEqual({ host: 'gitlab.com', owner: 'org', repo: 'project' });
  });

  it('parses ssh:// prefix URL', () => {
    const result = parseRemoteUrl('ssh://git@github.com/acme/repo.git');
    expect(result).toEqual({ host: 'github.com', owner: 'acme', repo: 'repo' });
  });

  it('preserves non-standard ssh:// ports while stripping protocol default ports', () => {
    const result = parseRemoteUrl('ssh://git@10.20.30.211:2224/Hermit/ai_purchase2.git');
    expect(result).toEqual({ host: '10.20.30.211:2224', owner: 'Hermit', repo: 'ai_purchase2' });
    expect(parseRemoteUrl('ssh://git@gitlab.corp.com:22/org/sub/repo.git')).toEqual({
      host: 'gitlab.corp.com',
      owner: 'org/sub',
      repo: 'repo',
    });
    expect(parseRemoteUrl('https://git.corp.example.com:443/team/repo.git')).toEqual({
      host: 'git.corp.example.com',
      owner: 'team',
      repo: 'repo',
    });
    expect(parseRemoteUrl('http://git.corp.example.com:80/team/repo.git')).toEqual({
      host: 'git.corp.example.com',
      owner: 'team',
      repo: 'repo',
    });
    expect(parseRemoteUrl('http://git.corp.example.com:8080/team/sub/repo.git')).toEqual({
      host: 'git.corp.example.com:8080',
      owner: 'team/sub',
      repo: 'repo',
    });
    expect(parseRemoteUrl('https://[::1]:8443/team/sub/repo.git')).toEqual({
      host: '[::1]:8443',
      owner: 'team/sub',
      repo: 'repo',
    });
  });

  it('distinguishes multi-level subgroups and SCP alias forms without misclassifying canonical port keys', () => {
    expect(parseRemoteUrl('https://gitlab.corp.com/group/sub/sub2/repo.git')).toEqual({
      host: 'gitlab.corp.com',
      owner: 'group/sub/sub2',
      repo: 'repo',
    });
    expect(parseRemoteUrl('git@corp-gitlab:group/sub/repo.git')).toEqual({
      host: 'corp-gitlab',
      owner: 'group/sub',
      repo: 'repo',
    });
    expect(parseRemoteUrl('corp-gitlab:group/sub/repo.git')).toEqual({
      host: 'corp-gitlab',
      owner: 'group/sub',
      repo: 'repo',
    });
    expect(parseRemoteTarget('git.corp.example.com:8443/team/repo')).toBeNull();
    expect(parseRemoteTarget('ssh://git@gitlab.corp.com:2222/group/sub/repo.git')).toMatchObject({
      kind: 'url',
      protocol: 'ssh',
      host: 'gitlab.corp.com:2222',
      hostname: 'gitlab.corp.com',
      port: '2222',
      hasExplicitPort: true,
      owner: 'group/sub',
      repo: 'repo',
    });
  });

  it('parses self-hosted URL', () => {
    const result = parseRemoteUrl('https://git.corp.example.com/team/internal-tool.git');
    expect(result).toEqual({ host: 'git.corp.example.com', owner: 'team', repo: 'internal-tool' });
  });

  it('preserves explicit HTTP(S) service ports for self-hosted remotes', () => {
    const result = parseRemoteUrl('https://git.corp.example.com:8443/team/internal-tool.git');
    expect(result).toEqual({ host: 'git.corp.example.com:8443', owner: 'team', repo: 'internal-tool' });
  });

  it('parses SSH alias format (e.g. github-work)', () => {
    const result = parseRemoteUrl('git@github-work:org/repo.git');
    expect(result).toEqual({ host: 'github-work', owner: 'org', repo: 'repo' });
  });

  it('parses SSH alias with hyphenated host and nested owner', () => {
    const result = parseRemoteUrl('git@gitlab-personal:myteam/backend.git');
    expect(result).toEqual({ host: 'gitlab-personal', owner: 'myteam', repo: 'backend' });
  });

  it('parses SSH alias without .git suffix', () => {
    const result = parseRemoteUrl('git@github-work:org/repo');
    expect(result).toEqual({ host: 'github-work', owner: 'org', repo: 'repo' });
  });

  it('returns null for invalid URL', () => {
    expect(parseRemoteUrl('not-a-url')).toBeNull();
    expect(parseRemoteUrl('')).toBeNull();
    expect(parseRemoteUrl('ftp://example.com/a/b')).toBeNull();
  });

  it('resolves SSH aliases asynchronously with cache, inflight dedup, and non-blocking sync reads', async () => {
    expect(parseSshGConfigOutput('hostname gitlab.corp.com\nport 2222\n', 'corp-alias')).toEqual({
      hostname: 'gitlab.corp.com',
      port: '2222',
      verified: true,
    });

    const execMock = vi.fn(async () => ({
      stdout: 'hostname 10.20.30.211\nport 2222\n',
      stderr: '',
    }));
    setRepoExecFile({
      offMain: execMock as never,
      offMainIdempotent: execMock as never,
    });

    // Cold sync lookup must stay non-blocking and never invoke ssh -G.
    expect(resolveSSHHostEndpointSync('corp-alias')).toEqual({ hostname: 'corp-alias', port: '22', verified: false });
    expect(execMock).not.toHaveBeenCalled();

    // Concurrent async calls with identical user/host deduplicate into one ssh -G invocation and populate cache.
    const [a, b] = await Promise.all([
      resolveSSHHostEndpoint('corp-alias', { username: 'git' }),
      resolveSSHHostEndpoint('corp-alias', { username: 'git' }),
    ]);
    expect(a).toEqual({ hostname: '10.20.30.211', port: '2222', verified: true });
    expect(b).toEqual({ hostname: '10.20.30.211', port: '2222', verified: true });
    expect(execMock).toHaveBeenCalledTimes(1);
    expect(execMock).toHaveBeenCalledWith('ssh', ['-G', 'git@corp-alias'], { timeout: 3000 });
    expect(resolveSSHHostEndpointSync('corp-alias', { username: 'git' })).toEqual({
      hostname: '10.20.30.211',
      port: '2222',
      verified: true,
    });

    // Different username on the same alias must NOT hit the git@corp-alias cache entry.
    expect(resolveSSHHostEndpointSync('corp-alias', { username: 'alice' })).toEqual({
      hostname: 'corp-alias',
      port: '22',
      verified: false,
    });
    await resolveSSHHostEndpoint('corp-alias', { username: 'alice' });
    expect(execMock).toHaveBeenCalledTimes(2);
    expect(execMock).toHaveBeenLastCalledWith('ssh', ['-G', 'alice@corp-alias'], { timeout: 3000 });

    // Reject option-like aliases or usernames safely without spawning ssh.
    expect(await resolveSSHHostEndpoint('-oProxyCommand=evil')).toEqual({
      hostname: '-oProxyCommand=evil',
      port: '22',
      verified: false,
    });
    expect(await resolveSSHHostEndpoint('corp-alias', { username: '-oProxyCommand=evil' })).toEqual({
      hostname: 'corp-alias',
      port: '22',
      verified: false,
    });
    expect(execMock).toHaveBeenCalledTimes(2);

    // Failed or incomplete ssh -G lookup (e.g. missing port line) returns verified: false.
    expect(parseSshGConfigOutput('hostname gitlab.corp.com\n', 'corp-alias')).toEqual({
      hostname: 'gitlab.corp.com',
      port: '22',
      verified: false,
    });
    execMock.mockResolvedValueOnce({ stdout: 'hostname gitlab.corp.com\n', stderr: '' });
    expect(await resolveSSHHostEndpoint('no-port-alias', { username: 'git' })).toEqual({
      hostname: 'no-port-alias',
      port: '22',
      verified: false,
    });
    execMock.mockRejectedValueOnce(new Error('ssh -G timed out'));
    expect(await resolveSSHHostEndpoint('broken-alias', { username: 'alice' })).toEqual({
      hostname: 'broken-alias',
      port: '22',
      verified: false,
    });
  });

  it('resolves distinct ports per SSH user via real OpenSSH ssh -G on a synthetic config without network', async () => {
    const root = await mkdtemp(join(tmpdir(), 'imcodes-ssh-user-match-'));
    const cfgPath = join(root, 'ssh_config');
    try {
      await writeFile(
        cfgPath,
        [
          'Match host corp-user-alias user alice',
          '  HostName 10.20.30.211',
          '  Port 2222',
          '',
          'Host corp-user-alias',
          '  HostName 10.20.30.211',
          '  Port 22',
          '',
        ].join('\n'),
      );
      setRepoExecFile({
        offMain: ((file: string, args: readonly string[], opts?: unknown) =>
          execFileAsync(file === 'ssh' ? 'ssh' : file, file === 'ssh' ? ['-F', cfgPath, ...args] : [...args], opts as never)
        ) as never,
        offMainIdempotent: ((file: string, args: readonly string[], opts?: unknown) =>
          execFileAsync(file === 'ssh' ? 'ssh' : file, file === 'ssh' ? ['-F', cfgPath, ...args] : [...args], opts as never)
        ) as never,
      });

      const alice = await resolveSSHHostEndpoint('corp-user-alias', { username: 'alice' });
      const bob = await resolveSSHHostEndpoint('corp-user-alias', { username: 'bob' });
      expect(alice).toEqual({ hostname: '10.20.30.211', port: '2222', verified: true });
      expect(bob).toEqual({ hostname: '10.20.30.211', port: '22', verified: true });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('parseRemotes', () => {
  it('parses multi-line git remote -v output', () => {
    const output = [
      'origin\thttps://github.com/acme/repo.git (fetch)',
      'origin\thttps://github.com/acme/repo.git (push)',
      'upstream\tgit@github.com:upstream/repo.git (fetch)',
      'upstream\tgit@github.com:upstream/repo.git (push)',
    ].join('\n');

    const remotes = parseRemotes(output);
    expect(remotes).toHaveLength(2);
    expect(remotes[0]).toMatchObject({ name: 'origin', host: 'github.com', owner: 'acme', repo: 'repo' });
    expect(remotes[1]).toMatchObject({ name: 'upstream', host: 'github.com', owner: 'upstream', repo: 'repo' });
  });

  it('only uses fetch lines and deduplicates by name', () => {
    const output = [
      'origin\thttps://github.com/a/b.git (fetch)',
      'origin\thttps://github.com/a/b.git (push)',
    ].join('\n');

    const remotes = parseRemotes(output);
    expect(remotes).toHaveLength(1);
  });

  it('skips push-only lines', () => {
    const output = 'deploy\thttps://github.com/a/b.git (push)\n';
    const remotes = parseRemotes(output);
    expect(remotes).toHaveLength(0);
  });

  it('handles empty output', () => {
    expect(parseRemotes('')).toEqual([]);
  });
});

describe('compareSemver', () => {
  it('returns 0 for equal versions', () => {
    expect(compareSemver('1.2.3', '1.2.3')).toBe(0);
  });

  it('returns 1 when first is greater (major)', () => {
    expect(compareSemver('2.0.0', '1.9.9')).toBe(1);
  });

  it('returns -1 when first is less (minor)', () => {
    expect(compareSemver('1.2.3', '1.3.0')).toBe(-1);
  });

  it('returns 1 when first is greater (patch)', () => {
    expect(compareSemver('1.2.4', '1.2.3')).toBe(1);
  });

  it('handles missing patch component', () => {
    expect(compareSemver('2.0', '1.9.9')).toBe(1);
    expect(compareSemver('1.0', '1.0.0')).toBe(0);
  });
});

describe('extractVersion', () => {
  it('extracts version from gh --version output', () => {
    expect(extractVersion('gh version 2.45.0 (2024-03-01)')).toBe('2.45.0');
  });

  it('extracts version from glab --version output', () => {
    expect(extractVersion('glab version 1.25.0 (2024-01-15)')).toBe('1.25.0');
  });

  it('returns null when no version present', () => {
    expect(extractVersion('no version info here')).toBeNull();
    expect(extractVersion('')).toBeNull();
  });
});

describe('detectRepo local branch context', () => {
  it('includes local currentBranch when provider CLI is missing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'imcodes-detect-'));
    const repoDir = join(root, 'repo');
    const binDir = join(root, 'bin');
    const oldPath = process.env.PATH;
    try {
      await mkdir(repoDir, { recursive: true });
      await mkdir(binDir, { recursive: true });
      const { stdout: gitPathRaw } = await execFileAsync('which', ['git']);
      const gitPath = gitPathRaw.trim();
      await symlink(gitPath, join(binDir, 'git'));

      await execFileAsync(gitPath, ['init'], { cwd: repoDir });
      await execFileAsync(gitPath, ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
      await execFileAsync(gitPath, ['config', 'user.name', 'Test User'], { cwd: repoDir });
      await execFileAsync(gitPath, ['checkout', '-b', 'feature/local'], { cwd: repoDir });
      await writeFile(join(repoDir, 'file.txt'), 'hello\n');
      await execFileAsync(gitPath, ['add', 'file.txt'], { cwd: repoDir });
      await execFileAsync(gitPath, ['commit', '-m', 'initial'], { cwd: repoDir });
      await execFileAsync(gitPath, ['remote', 'add', 'origin', 'https://github.com/acme/widgets.git'], { cwd: repoDir });

      process.env.PATH = binDir;
      const result = await detectRepo(repoDir);

      expect(result.status).toBe('cli_missing');
      expect(result.info?.currentBranch).toBe('feature/local');
      expect(result.info?.owner).toBe('acme');
      expect(result.info?.repo).toBe('widgets');
    } finally {
      process.env.PATH = oldPath;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('deduplicates concurrent detection for the same project directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'imcodes-detect-cache-'));
    const repoDir = join(root, 'repo');
    const binDir = join(root, 'bin');
    const countFile = join(root, 'gh-count');
    const oldPath = process.env.PATH;
    try {
      await mkdir(repoDir, { recursive: true });
      await mkdir(binDir, { recursive: true });
      await writeFile(countFile, '0\n');

      const gitScript = `#!/bin/bash
set -e
cmd="$*"
if [ "$cmd" = "remote -v" ]; then
  printf 'origin\\thttps://github.com/acme/widgets.git (fetch)\\n'
elif [ "$cmd" = "symbolic-ref refs/remotes/origin/HEAD --short" ]; then
  printf 'origin/main\\n'
elif [ "$cmd" = "symbolic-ref --quiet --short HEAD" ]; then
  printf 'main\\n'
else
  echo "unexpected git command: $cmd" >&2
  exit 1
fi
`;
      const ghScript = `#!/bin/bash
set -e
count="$(<"${countFile}")"
printf '%s\\n' "$((count + 1))" > "${countFile}"
if [ "$1" = "--version" ]; then
  printf 'gh version 2.45.0 (2024-03-01)\\n'
  exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  exit 0
fi
echo "unexpected gh command: $*" >&2
exit 1
`;
      const whichScript = `#!/bin/bash
set -e
if [ "$1" = "gh" ]; then
  printf '${join(binDir, 'gh')}\\n'
  exit 0
fi
exit 1
`;
      await writeFile(join(binDir, 'git'), gitScript);
      await writeFile(join(binDir, 'gh'), ghScript);
      await writeFile(join(binDir, 'which'), whichScript);
      await chmod(join(binDir, 'git'), 0o755);
      await chmod(join(binDir, 'gh'), 0o755);
      await chmod(join(binDir, 'which'), 0o755);

      process.env.PATH = binDir;
      const [first, second] = await Promise.all([
        detectRepo(repoDir),
        detectRepo(repoDir),
      ]);

      expect(first.status).toBe('ok');
      expect(second.status).toBe('ok');
      expect(first.info?.repo).toBe('widgets');
      expect(second.info?.repo).toBe('widgets');
      expect((await readFile(countFile, 'utf8')).trim()).toBe('2');
    } finally {
      process.env.PATH = oldPath;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('detects self-hosted GitLab even when `glab auth status` exits non-zero from an unrelated failing host', async () => {
    // Regression: the self-hosted instance (10.20.30.211, custom SSH port 2224) is
    // logged in, but an expired gitlab.com token makes `glab auth status` exit
    // non-zero. The old code ran it in a try/catch and discarded the output on the
    // throw — so the good host (still present in stderr) was masked → UNKNOWN.
    const root = await mkdtemp(join(tmpdir(), 'imcodes-detect-glab-'));
    const repoDir = join(root, 'repo');
    const binDir = join(root, 'bin');
    const oldPath = process.env.PATH;
    try {
      await mkdir(repoDir, { recursive: true });
      await mkdir(binDir, { recursive: true });

      const gitScript = `#!/bin/bash
cmd="$*"
if [ "$cmd" = "remote -v" ]; then
  printf 'origin\\tssh://git@10.20.30.211:2224/root/dj_platform.git (fetch)\\n'
  printf 'origin\\tssh://git@10.20.30.211:2224/root/dj_platform.git (push)\\n'
elif [ "$cmd" = "symbolic-ref refs/remotes/origin/HEAD --short" ]; then
  printf 'origin/main\\n'
elif [ "$cmd" = "symbolic-ref --quiet --short HEAD" ]; then
  printf 'main\\n'
elif [ "$cmd" = "branch --show-current" ]; then
  printf 'main\\n'
else
  exit 0
fi
`;
      // glab: self-hosted host IS logged in, but glab exits non-zero because the
      // configured gitlab.com token is expired. The host still appears in stderr.
      const glabScript = `#!/bin/bash
if [ "$1" = "--version" ]; then printf 'glab 1.89.0 (test)\\n'; exit 0; fi
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  printf 'gitlab.com: API call failed: 401 invalid_token\\n' >&2
  printf '10.20.30.211: logged in as root\\n' >&2
  printf 'could not authenticate to one or more of the configured GitLab instances.\\n' >&2
  exit 1
fi
exit 1
`;
      const whichScript = `#!/bin/bash
if [ "$1" = "glab" ]; then printf '${join(binDir, 'glab')}\\n'; exit 0; fi
exit 1
`;
      await writeFile(join(binDir, 'git'), gitScript);
      await writeFile(join(binDir, 'glab'), glabScript);
      await writeFile(join(binDir, 'which'), whichScript);
      await chmod(join(binDir, 'git'), 0o755);
      await chmod(join(binDir, 'glab'), 0o755);
      await chmod(join(binDir, 'which'), 0o755);

      process.env.PATH = binDir;
      const result = await detectRepo(repoDir);

      expect(result.info?.platform).toBe('gitlab');
      expect(result.status).toBe('ok');
      expect(result.info?.owner).toBe('root');
      expect(result.info?.repo).toBe('dj_platform');
      expect(result.info?.apiUrl).toBe('https://10.20.30.211/api/v4');
      expect(result.cliAuth).toBe(true);
    } finally {
      process.env.PATH = oldPath;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('preserves non-default HTTPS service ports for self-hosted CLI auth and apiUrl without affecting SSH ports', async () => {
    const root = await mkdtemp(join(tmpdir(), 'imcodes-detect-https-port-'));
    const repoDir = join(root, 'repo');
    const binDir = join(root, 'bin');
    const authTargetsFile = join(root, 'gh-auth-targets.txt');
    const oldPath = process.env.PATH;
    try {
      await mkdir(repoDir, { recursive: true });
      await mkdir(binDir, { recursive: true });
      await writeFile(authTargetsFile, '');

      const gitScript = `#!/bin/bash
cmd="$*"
if [ "$cmd" = "remote -v" ]; then
  printf 'origin\\thttps://github.corp.example.com:8443/team/internal-tool.git (fetch)\\n'
  printf 'origin\\thttps://github.corp.example.com:8443/team/internal-tool.git (push)\\n'
elif [ "$cmd" = "symbolic-ref refs/remotes/origin/HEAD --short" ]; then
  printf 'origin/main\\n'
elif [ "$cmd" = "symbolic-ref --quiet --short HEAD" ]; then
  printf 'main\\n'
else
  exit 0
fi
`;
      const ghScript = `#!/bin/bash
if [ "$1" = "--version" ]; then printf 'gh version 2.45.0 (test)\\n'; exit 0; fi
if [ "$1" = "auth" ] && [ "$2" = "status" ] && [ "$3" = "--hostname" ]; then
  printf '%s\\n' "$4" >> "${authTargetsFile}"
  if [ "$4" = "github.corp.example.com:8443" ]; then
    exit 0
  fi
  exit 1
fi
exit 1
`;
      const whichScript = `#!/bin/bash
if [ "$1" = "gh" ]; then printf '${join(binDir, 'gh')}\\n'; exit 0; fi
exit 1
`;
      await writeFile(join(binDir, 'git'), gitScript);
      await writeFile(join(binDir, 'gh'), ghScript);
      await writeFile(join(binDir, 'which'), whichScript);
      await chmod(join(binDir, 'git'), 0o755);
      await chmod(join(binDir, 'gh'), 0o755);
      await chmod(join(binDir, 'which'), 0o755);

      process.env.PATH = binDir;
      const result = await detectRepo(repoDir);

      expect(result.status).toBe('ok');
      expect(result.info?.platform).toBe('github');
      expect(result.info?.apiUrl).toBe('https://github.corp.example.com:8443/api/v3');
      expect(result.cliAuth).toBe(true);
      const probed = (await readFile(authTargetsFile, 'utf8')).trim().split('\n');
      expect(probed).toEqual(['github.corp.example.com:8443', 'github.corp.example.com:8443']);
    } finally {
      process.env.PATH = oldPath;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('preserves non-default HTTPS service ports on known public domains (e.g. github.com:8443) for CLI auth and apiUrl', async () => {
    const root = await mkdtemp(join(tmpdir(), 'imcodes-detect-known-https-port-'));
    const repoDir = join(root, 'repo');
    const binDir = join(root, 'bin');
    const authTargetsFile = join(root, 'gh-auth-targets.txt');
    const oldPath = process.env.PATH;
    try {
      await mkdir(repoDir, { recursive: true });
      await mkdir(binDir, { recursive: true });
      await writeFile(authTargetsFile, '');

      const gitScript = `#!/bin/bash
cmd="$*"
if [ "$cmd" = "remote -v" ]; then
  printf 'origin\\thttps://github.com:8443/acme/repo.git (fetch)\\n'
  printf 'origin\\thttps://github.com:8443/acme/repo.git (push)\\n'
elif [ "$cmd" = "symbolic-ref refs/remotes/origin/HEAD --short" ]; then
  printf 'origin/main\\n'
elif [ "$cmd" = "symbolic-ref --quiet --short HEAD" ]; then
  printf 'main\\n'
else
  exit 0
fi
`;
      const ghScript = `#!/bin/bash
if [ "$1" = "--version" ]; then printf 'gh version 2.45.0 (test)\\n'; exit 0; fi
if [ "$1" = "auth" ] && [ "$2" = "status" ] && [ "$3" = "--hostname" ]; then
  printf '%s\\n' "$4" >> "${authTargetsFile}"
  if [ "$4" = "github.com:8443" ]; then
    exit 0
  fi
  exit 1
fi
exit 1
`;
      const whichScript = `#!/bin/bash
if [ "$1" = "gh" ]; then printf '${join(binDir, 'gh')}\\n'; exit 0; fi
exit 1
`;
      await writeFile(join(binDir, 'git'), gitScript);
      await writeFile(join(binDir, 'gh'), ghScript);
      await writeFile(join(binDir, 'which'), whichScript);
      await chmod(join(binDir, 'git'), 0o755);
      await chmod(join(binDir, 'gh'), 0o755);
      await chmod(join(binDir, 'which'), 0o755);

      process.env.PATH = binDir;
      const result = await detectRepo(repoDir);

      expect(result.status).toBe('ok');
      expect(result.info?.platform).toBe('github');
      expect(result.info?.apiUrl).toBe('https://github.com:8443/api/v3');
      expect(result.cliAuth).toBe(true);
      const probed = (await readFile(authTargetsFile, 'utf8')).trim().split('\n');
      expect(probed).toEqual(['github.com:8443']);
    } finally {
      process.env.PATH = oldPath;
      await rm(root, { recursive: true, force: true });
    }
  });
});
