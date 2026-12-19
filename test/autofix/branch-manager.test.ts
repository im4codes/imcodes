import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildBranchName,
  createBranch,
  getCurrentSha,
  hasUncommittedChanges,
  mergeBranch,
  pushBranch,
} from '../../src/autofix/branch-manager.js';

function gitSync(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

describe('buildBranchName', () => {
  it('formats as fix/<id>-<slug>', () => {
    expect(buildBranchName('42', 'Fix login redirect')).toBe('fix/42-fix-login-redirect');
  });

  it('sanitizes special chars in title', () => {
    expect(buildBranchName('7', 'feat: [WIP] Add OAuth2 & PKCE')).toBe('fix/7-feat-wip-add-oauth2-pkce');
  });

  it('handles numeric issue ID', () => {
    const result = buildBranchName('123', 'Simple fix');
    expect(result).toMatch(/^fix\/123-/);
  });

  it('truncates long titles', () => {
    const result = buildBranchName('1', 'A'.repeat(200));
    // slug part should be max 50 chars
    const slug = result.replace('fix/1-', '');
    expect(slug.length).toBeLessThanOrEqual(50);
  });

  it('collapses multiple spaces and special chars', () => {
    expect(buildBranchName('5', 'Fix   bug --- now')).toBe('fix/5-fix-bug-now');
  });

  it('does not end with hyphen', () => {
    const result = buildBranchName('1', 'test');
    expect(result).not.toMatch(/-$/);
  });
});

describe('autofix branch-manager git operations & injection guards', () => {
  const tempDirs: string[] = [];

  function makeTempRepo(withBareRemote = false): { repoDir: string; remoteDir?: string; markerPath: string } {
    const root = mkdtempSync(join(tmpdir(), 'imcodes-autofix-bm-'));
    tempDirs.push(root);
    const repoDir = join(root, 'repo');
    const markerPath = join(root, 'pwn-marker');

    gitSync(root, 'init', '-b', 'main', repoDir);
    gitSync(repoDir, 'config', 'user.name', 'Test User');
    gitSync(repoDir, 'config', 'user.email', 'test@example.com');
    writeFileSync(join(repoDir, 'README.md'), 'initial\n', 'utf8');
    gitSync(repoDir, 'add', 'README.md');
    gitSync(repoDir, 'commit', '-m', 'Initial commit');

    if (withBareRemote) {
      const remoteDir = join(root, 'remote.git');
      gitSync(root, 'init', '--bare', remoteDir);
      gitSync(repoDir, 'remote', 'add', 'origin', remoteDir);
      gitSync(repoDir, 'push', '-u', 'origin', 'main');
      return { repoDir, remoteDir, markerPath };
    }
    return { repoDir, markerPath };
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('creates a new branch from base and switches to an existing branch gracefully', async () => {
    const { repoDir } = makeTempRepo();

    const first = await createBranch({
      issueId: '42',
      title: 'Fix login redirect',
      baseBranch: 'main',
      cwd: repoDir,
    });
    expect(first).toEqual({
      name: 'fix/42-fix-login-redirect',
      baseBranch: 'main',
      created: true,
    });
    expect(gitSync(repoDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('fix/42-fix-login-redirect');

    // Switch back to main and invoke createBranch again for the same issue
    gitSync(repoDir, 'checkout', 'main');
    const second = await createBranch({
      issueId: '42',
      title: 'Fix login redirect',
      baseBranch: 'main',
      cwd: repoDir,
    });
    expect(second).toEqual({
      name: 'fix/42-fix-login-redirect',
      baseBranch: 'main',
      created: false,
    });
    expect(gitSync(repoDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('fix/42-fix-login-redirect');
  });

  it('supports slash-separated baseBranch like release/v1.0', async () => {
    const { repoDir } = makeTempRepo();
    gitSync(repoDir, 'checkout', '-b', 'release/v1.0');
    gitSync(repoDir, 'checkout', 'main');

    const info = await createBranch({
      issueId: '99',
      title: 'Patch release',
      baseBranch: 'release/v1.0',
      cwd: repoDir,
    });
    expect(info).toEqual({
      name: 'fix/99-patch-release',
      baseBranch: 'release/v1.0',
      created: true,
    });
    expect(gitSync(repoDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('fix/99-patch-release');
  });

  it('reads current HEAD SHA and detects uncommitted working tree changes', async () => {
    const { repoDir } = makeTempRepo();

    const sha = await getCurrentSha(repoDir);
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(sha).toBe(gitSync(repoDir, 'rev-parse', 'HEAD'));
    expect(await hasUncommittedChanges(repoDir)).toBe(false);

    writeFileSync(join(repoDir, 'README.md'), 'modified\n', 'utf8');
    expect(await hasUncommittedChanges(repoDir)).toBe(true);
  });

  it('merges feature branch with --no-ff and aborts cleanly on merge conflict', async () => {
    const { repoDir } = makeTempRepo();

    const created = await createBranch({
      issueId: '7',
      title: 'Feature change',
      baseBranch: 'main',
      cwd: repoDir,
    });
    writeFileSync(join(repoDir, 'feature.txt'), 'hello\n', 'utf8');
    gitSync(repoDir, 'add', 'feature.txt');
    gitSync(repoDir, 'commit', '-m', 'Add feature');

    await mergeBranch({
      branchName: created.name,
      baseBranch: 'main',
      cwd: repoDir,
    });
    expect(gitSync(repoDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
    expect(gitSync(repoDir, 'log', '-1', '--pretty=%s')).toBe(`Auto-fix: merge ${created.name}`);

    // Now create conflicting commits on main vs another feature branch
    const conflictBranch = await createBranch({
      issueId: '8',
      title: 'Conflict branch',
      baseBranch: 'main',
      cwd: repoDir,
    });
    writeFileSync(join(repoDir, 'README.md'), 'branch change\n', 'utf8');
    gitSync(repoDir, 'add', 'README.md');
    gitSync(repoDir, 'commit', '-m', 'Branch edit');

    gitSync(repoDir, 'checkout', 'main');
    writeFileSync(join(repoDir, 'README.md'), 'main change\n', 'utf8');
    gitSync(repoDir, 'add', 'README.md');
    gitSync(repoDir, 'commit', '-m', 'Main edit');

    await expect(
      mergeBranch({ branchName: conflictBranch.name, baseBranch: 'main', cwd: repoDir }),
    ).rejects.toThrow(`Merge conflict: ${conflictBranch.name} → main`);

    // merge --abort leaves the working tree clean with no MERGE_HEAD
    expect(await hasUncommittedChanges(repoDir)).toBe(false);
    expect(existsSync(join(repoDir, '.git', 'MERGE_HEAD'))).toBe(false);
  });

  it('pushes branch to origin and sets upstream tracking', async () => {
    const { repoDir, remoteDir } = makeTempRepo(true);

    const created = await createBranch({
      issueId: '15',
      title: 'Push test',
      baseBranch: 'main',
      cwd: repoDir,
    });
    writeFileSync(join(repoDir, 'pushed.txt'), 'ok\n', 'utf8');
    gitSync(repoDir, 'add', 'pushed.txt');
    gitSync(repoDir, 'commit', '-m', 'Push commit');

    await pushBranch(created.name, repoDir);

    const remoteHead = gitSync(remoteDir!, 'rev-parse', `refs/heads/${created.name}`);
    expect(remoteHead).toBe(await getCurrentSha(repoDir));
    expect(gitSync(repoDir, 'rev-parse', '--abbrev-ref', `${created.name}@{upstream}`)).toBe(
      `origin/${created.name}`,
    );
  });

  it('rejects unsafe ref names (leading -, +, empty, whitespace, control chars, ..) before running git', async () => {
    const { repoDir, markerPath } = makeTempRepo(true);
    const unsafePayloads = [
      '',
      '-evil',
      '--upload-pack=echo',
      '+main',
      `$(touch ${markerPath})`,
      `\`touch ${markerPath}\``,
      `main; touch ${markerPath}`,
      `fix/1"$(touch ${markerPath})"`,
      'main\ntouch pwn',
      'main\rtouch pwn',
      'main\x00pwn',
      'fix/../main',
      'fix/bad.lock',
      'fix/bad@{1}',
      '@',
      '/leading',
      'trailing/',
      'double//slash',
    ];

    for (const payload of unsafePayloads) {
      await expect(
        createBranch({ issueId: '1', title: 'Test', baseBranch: payload, cwd: repoDir }),
      ).rejects.toThrow(/Invalid baseBranch/);

      await expect(
        mergeBranch({ branchName: payload, baseBranch: 'main', cwd: repoDir }),
      ).rejects.toThrow(/Invalid branchName/);

      await expect(
        mergeBranch({ branchName: 'fix/1-test', baseBranch: payload, cwd: repoDir }),
      ).rejects.toThrow(/Invalid baseBranch/);

      await expect(pushBranch(payload, repoDir)).rejects.toThrow(/Invalid branchName/);
    }

    const unsafeIssueIds = [
      '',
      `$(touch ${markerPath})`,
      `\`touch ${markerPath}\``,
      `42; touch ${markerPath}`,
      `42"$(touch ${markerPath})"`,
      '42\ntouch',
      '42\rtouch',
      '42\x00pwn',
      '../main',
      '42@{1}',
      '42//bad',
      '42.lock/x',
    ];
    for (const issueId of unsafeIssueIds) {
      await expect(
        createBranch({ issueId, title: 'Test', baseBranch: 'main', cwd: repoDir }),
      ).rejects.toThrow(/Invalid (issueId|branchName)/);
    }

    expect(existsSync(markerPath)).toBe(false);
  });

  it('never invokes a shell when valid git branch names contain metacharacters ($(...), backticks, ;, ")', async () => {
    const { repoDir, remoteDir } = makeTempRepo(true);
    // Keep the marker filename relative and dot-free so the ref stays valid under
    // dot-prefixed TMPDIRs (e.g. /Users/ci-runner/.ci-cache/tmp) while still
    // executing via /bin/sh -c if a shell were ever invoked.
    const markerName = 'pwn-marker';
    const repoMarkerPath = join(repoDir, markerName);

    // Sanity check: passing the payload through /bin/sh genuinely creates the marker.
    const probeDir = mkdtempSync(join(repoDir, '..', 'probe-'));
    const probeMarker = join(probeDir, markerName);
    execFileSync('/bin/sh', ['-c', `echo 42$(touch>${markerName})`], { cwd: probeDir });
    expect(existsSync(probeMarker)).toBe(true);

    // Non-whitespace metacharacters that git check-ref-format allows as literal ref names;
    // under child_process.exec these would expand in /bin/sh (including inside -m "...").
    const nonWhitespacePayloads = [
      `42$(touch>${markerName})`,
      `43\`touch>${markerName}\``,
      `44;touch>${markerName}`,
      `45"$(touch>${markerName})"`,
    ];

    for (const issueId of nonWhitespacePayloads) {
      const info = await createBranch({
        issueId,
        title: 'Safe exec',
        baseBranch: 'main',
        cwd: repoDir,
      });
      expect(info.created).toBe(true);
      expect(existsSync(repoMarkerPath)).toBe(false);

      const safeFile = `file-${nonWhitespacePayloads.indexOf(issueId)}.txt`;
      writeFileSync(join(repoDir, safeFile), 'ok\n', 'utf8');
      gitSync(repoDir, 'add', safeFile);
      gitSync(repoDir, 'commit', '-m', 'Add file');

      await pushBranch(info.name, repoDir);
      expect(existsSync(repoMarkerPath)).toBe(false);
      expect(gitSync(remoteDir!, 'rev-parse', `refs/heads/${info.name}`)).toBe(await getCurrentSha(repoDir));

      await mergeBranch({ branchName: info.name, baseBranch: 'main', cwd: repoDir });
      expect(existsSync(repoMarkerPath)).toBe(false);
      expect(gitSync(repoDir, 'log', '-1', '--pretty=%s')).toBe(`Auto-fix: merge ${info.name}`);
    }
  });
});
