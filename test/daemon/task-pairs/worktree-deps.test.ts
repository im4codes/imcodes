import { execFileSync } from 'node:child_process';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync,
  realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SHARED_WORKTREE_EXCLUDE_BLOCK_END,
  SHARED_WORKTREE_EXCLUDE_BLOCK_START,
  linkSharedWorktreeDependencies,
} from '../../../src/daemon/task-pairs/worktree-deps.js';
import { stripHeavyIgnoredDirs } from '../../../src/daemon/task-pairs/workspace-hygiene.js';
import { provisionTaskPairWorkspace, setTaskPairWorkspaceDepsForTests } from '../../../src/daemon/task-pairs/workspace.js';
import { buildExecutorPairBrief } from '../../../src/daemon/task-pairs/messages.js';
import type { TaskPairState } from '../../../shared/task-pair.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'imcodes-wtdeps-'): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

function initRepo(dir: string, files: Record<string, string>): string {
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  return git(dir, ['rev-parse', 'HEAD']);
}

function writeFakeNodeModules(pkgDir: string, marker: string): void {
  const pkg = join(pkgDir, 'node_modules', 'fake-pkg');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'index.js'), `module.exports = ${JSON.stringify(marker)};\n`, 'utf8');
}

function addWorktree(repo: string, wtPath: string, rev = 'HEAD'): string {
  git(repo, ['worktree', 'add', '--detach', wtPath, rev]);
  return realpathSync(wtPath);
}

afterEach(() => {
  setTaskPairWorkspaceDepsForTests(undefined);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup if a test changed permissions.
    }
  }
});

describe('linkSharedWorktreeDependencies', () => {
  it('links root, depth-1, and depth-2 node_modules under trailing-slash .gitignore with clean git status and preserved info/exclude', async () => {
    const base = makeTempDir();
    const project = join(base, 'project');
    const wt = join(base, 'wt');
    mkdirSync(project);

    const gitignoreContent = 'node_modules/\ndist/\n';
    initRepo(project, {
      '.gitignore': gitignoreContent,
      'package.json': '{"name":"root"}',
      'package-lock.json': '{"lockfileVersion":3,"packages":{"":{}}}',
      'server/package.json': '{"name":"server"}',
      'server/package-lock.json': '{"lockfileVersion":3,"packages":{"server":{}}}',
      'apps/pc-app/package.json': '{"name":"pc-app"}',
      'apps/pc-app/package-lock.json': '{"lockfileVersion":3,"packages":{"pc-app":{}}}',
      'a/b/c/package.json': '{"name":"too-deep"}',
      'a/b/c/package-lock.json': '{"lockfileVersion":3,"packages":{"deep":{}}}',
    });
    const excludePath = join(project, '.git', 'info', 'exclude');
    const userLine = '# user custom rule\n*.local-scratch\n';
    writeFileSync(excludePath, userLine, 'utf8');

    writeFakeNodeModules(project, 'root');
    writeFakeNodeModules(join(project, 'server'), 'server');
    writeFakeNodeModules(join(project, 'apps', 'pc-app'), 'pc-app');
    writeFakeNodeModules(join(project, 'a', 'b', 'c'), 'deep');

    const wtReal = addWorktree(project, wt);
    const res = await linkSharedWorktreeDependencies(project, wtReal);

    expect(res.linked).toEqual(['.', 'apps/pc-app', 'server']);
    expect(res.skipped).toEqual([]);
    for (const rel of ['node_modules', 'server/node_modules', 'apps/pc-app/node_modules']) {
      const linkPath = join(wtReal, rel);
      expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
      expect(realpathSync(linkPath)).toBe(realpathSync(join(project, rel)));
    }
    expect(existsSync(join(wtReal, 'a/b/c/node_modules'))).toBe(false);

    // Both worktree and main checkout must remain completely clean.
    expect(git(wtReal, ['status', '--porcelain'])).toBe('');
    expect(git(project, ['status', '--porcelain'])).toBe('');
    // Tracked .gitignore untouched; extensions.worktreeConfig never enabled.
    expect(readFileSync(join(project, '.gitignore'), 'utf8')).toBe(gitignoreContent);
    expect(() => git(project, ['config', '--get', 'extensions.worktreeConfig'])).toThrow();

    // User lines in info/exclude are preserved intact outside the bounded marked block.
    const excludeAfter = readFileSync(excludePath, 'utf8');
    expect(excludeAfter.startsWith(userLine)).toBe(true);
    expect(excludeAfter).toContain(SHARED_WORKTREE_EXCLUDE_BLOCK_START);
    expect(excludeAfter).toContain('/node_modules');
    expect(excludeAfter).toContain('/server/node_modules');
    expect(excludeAfter).toContain('/apps/pc-app/node_modules');
    expect(excludeAfter).toContain(SHARED_WORKTREE_EXCLUDE_BLOCK_END);

    // Re-running is idempotent.
    const second = await linkSharedWorktreeDependencies(project, wtReal);
    expect(second.linked).toEqual([]);
    expect(second.skipped.map((s) => `${s.rel}:${s.reason}`)).toEqual([
      '.:already_exists',
      'apps/pc-app:already_exists',
      'server:already_exists',
    ]);
    expect(readFileSync(excludePath, 'utf8')).toBe(excludeAfter);
  });

  it('links cleanly without modifying info/exclude when .gitignore omits trailing slash', async () => {
    const base = makeTempDir();
    const project = join(base, 'project');
    const wt = join(base, 'wt');
    mkdirSync(project);

    initRepo(project, {
      '.gitignore': 'node_modules\n',
      'package.json': '{"name":"no-slash"}',
      'package-lock.json': '{"lockfileVersion":3,"a":1}',
    });
    const excludePath = join(project, '.git', 'info', 'exclude');
    const beforeExclude = readFileSync(excludePath, 'utf8');
    writeFakeNodeModules(project, 'no-slash');

    const wtReal = addWorktree(project, wt);
    const res = await linkSharedWorktreeDependencies(project, wtReal);

    expect(res.linked).toEqual(['.']);
    expect(lstatSync(join(wtReal, 'node_modules')).isSymbolicLink()).toBe(true);
    expect(git(wtReal, ['status', '--porcelain'])).toBe('');
    expect(readFileSync(excludePath, 'utf8')).toBe(beforeExclude);
  });

  it('falls back to package.json parity when no lockfile exists and rejects missing manifest', async () => {
    const base = makeTempDir();
    const project = join(base, 'project');
    const wt = join(base, 'wt');
    mkdirSync(project);

    initRepo(project, {
      '.gitignore': 'node_modules/\n',
      'match-pkg/package.json': '{"name":"match"}',
      'mismatch-pkg/package.json': '{"name":"v1"}',
      'no-manifest/README.md': 'hi',
    });
    writeFakeNodeModules(join(project, 'match-pkg'), 'm');
    writeFakeNodeModules(join(project, 'mismatch-pkg'), 'mm');
    writeFakeNodeModules(join(project, 'no-manifest'), 'nm');

    const wtReal = addWorktree(project, wt);
    writeFileSync(join(wtReal, 'mismatch-pkg/package.json'), '{"name":"v2"}', 'utf8');

    const res = await linkSharedWorktreeDependencies(project, wtReal);
    expect(res.linked).toEqual(['match-pkg']);
    expect(res.skipped).toEqual(expect.arrayContaining([
      expect.objectContaining({ rel: 'mismatch-pkg', reason: 'lockfile_mismatch' }),
      expect.objectContaining({ rel: 'no-manifest', reason: 'no_manifest' }),
    ]));
  });

  it('skips linking when lockfile differs at an older baseCommit', async () => {
    const base = makeTempDir();
    const project = join(base, 'project');
    const wt = join(base, 'wt');
    mkdirSync(project);

    const oldCommit = initRepo(project, {
      '.gitignore': 'node_modules/\n',
      'package.json': '{"name":"root"}',
      'package-lock.json': '{"lockfileVersion":3,"rev":1}',
    });
    writeFileSync(join(project, 'package-lock.json'), '{"lockfileVersion":3,"rev":2}', 'utf8');
    git(project, ['add', 'package-lock.json']);
    git(project, ['commit', '-m', 'bump lockfile']);
    writeFakeNodeModules(project, 'rev2');

    const wtReal = addWorktree(project, wt, oldCommit);
    const res = await linkSharedWorktreeDependencies(project, wtReal);

    expect(res.linked).toEqual([]);
    expect(res.skipped).toEqual([
      { rel: '.', reason: 'lockfile_mismatch', detail: 'package-lock.json' },
    ]);
    expect(existsSync(join(wtReal, 'node_modules'))).toBe(false);
  });

  it('skips linking and leaves info/exclude untouched when node_modules is not git-ignored', async () => {
    const base = makeTempDir();
    const project = join(base, 'project');
    const wt = join(base, 'wt');
    mkdirSync(project);

    initRepo(project, {
      '.gitignore': 'dist/\n',
      'package.json': '{"name":"root"}',
      'package-lock.json': '{"lockfileVersion":3}',
    });
    const excludePath = join(project, '.git', 'info', 'exclude');
    const beforeExclude = readFileSync(excludePath, 'utf8');
    writeFakeNodeModules(project, 'root');

    const wtReal = addWorktree(project, wt);
    const res = await linkSharedWorktreeDependencies(project, wtReal);

    expect(res.linked).toEqual([]);
    expect(res.skipped).toEqual([{ rel: '.', reason: 'not_ignored' }]);
    expect(existsSync(join(wtReal, 'node_modules'))).toBe(false);
    expect(git(wtReal, ['status', '--porcelain'])).toBe('');
    expect(readFileSync(excludePath, 'utf8')).toBe(beforeExclude);
  });

  it('skips linking when a tracked file exists under node_modules', async () => {
    const base = makeTempDir();
    const project = join(base, 'project');
    const wt = join(base, 'wt');
    mkdirSync(project);

    initRepo(project, {
      '.gitignore': 'node_modules/\n',
      'package.json': '{"name":"root"}',
      'package-lock.json': '{"lockfileVersion":3}',
    });
    mkdirSync(join(project, 'node_modules'), { recursive: true });
    writeFileSync(join(project, 'node_modules', 'tracked.js'), 'export default 1;\n', 'utf8');
    git(project, ['add', '-f', 'node_modules/tracked.js']);
    git(project, ['commit', '-m', 'track file in node_modules']);
    const excludePath = join(project, '.git', 'info', 'exclude');
    const beforeExclude = readFileSync(excludePath, 'utf8');

    const wtReal = addWorktree(project, wt);
    // Remove only the tracked file? No: it already exists in wt, so test a subpackage or separate case where dir is absent
    rmSync(join(wtReal, 'node_modules'), { recursive: true, force: true });
    const res = await linkSharedWorktreeDependencies(project, wtReal);

    expect(res.linked).toEqual([]);
    expect(res.skipped).toEqual([{ rel: '.', reason: 'tracked_files' }]);
    expect(existsSync(join(wtReal, 'node_modules'))).toBe(false);
    expect(readFileSync(excludePath, 'utf8')).toBe(beforeExclude);
  });

  it('refuses symlinked worktree subdir escapes, symlinked source node_modules, and same root', async () => {
    const base = makeTempDir();
    const project = join(base, 'project');
    const outside = join(base, 'outside');
    const wt = join(base, 'wt');
    mkdirSync(project);
    mkdirSync(outside);

    initRepo(project, {
      '.gitignore': 'node_modules/\n',
      'web/package.json': '{"name":"web"}',
      'web/package-lock.json': '{"lockfileVersion":3}',
      'srcnm/package.json': '{"name":"srcnm"}',
      'srcnm/package-lock.json': '{"lockfileVersion":3}',
    });
    writeFakeNodeModules(join(project, 'web'), 'web');
    const extTarget = join(base, 'ext-nm');
    writeFakeNodeModules(extTarget, 'ext');
    symlinkSync(join(extTarget, 'node_modules'), join(project, 'srcnm', 'node_modules'), 'dir');

    // Same root is rejected.
    const sameRes = await linkSharedWorktreeDependencies(project, project);
    expect(sameRes.linked).toEqual([]);
    expect(sameRes.skipped).toEqual([{ rel: '.', reason: 'same_root' }]);

    const wtReal = addWorktree(project, wt);
    rmSync(join(wtReal, 'web'), { recursive: true, force: true });
    symlinkSync(outside, join(wtReal, 'web'), 'dir');

    const res = await linkSharedWorktreeDependencies(project, wtReal);
    expect(res.linked).toEqual([]);
    expect(res.skipped).toEqual(expect.arrayContaining([
      { rel: 'srcnm', reason: 'source_not_dir' },
      { rel: 'web', reason: 'worktree_symlink_escape' },
    ]));
    expect(existsSync(join(outside, 'node_modules'))).toBe(false);
  });

  it('handles concurrent provisions cleanly without corrupting info/exclude', async () => {
    const base = makeTempDir();
    const project = join(base, 'project');
    mkdirSync(project);

    initRepo(project, {
      '.gitignore': 'node_modules/\n',
      'package.json': '{"name":"root"}',
      'package-lock.json': '{"lockfileVersion":3}',
      'server/package.json': '{"name":"server"}',
      'server/package-lock.json': '{"lockfileVersion":3}',
      'web/package.json': '{"name":"web"}',
      'web/package-lock.json': '{"lockfileVersion":3}',
    });
    writeFakeNodeModules(project, 'root');
    writeFakeNodeModules(join(project, 'server'), 'server');
    writeFakeNodeModules(join(project, 'web'), 'web');
    const excludePath = join(project, '.git', 'info', 'exclude');
    writeFileSync(excludePath, '# keep-me\n*.tmp\n', 'utf8');

    const worktrees = Array.from({ length: 5 }, (_, i) => addWorktree(project, join(base, `wt-${i}`)));
    const results = await Promise.all(worktrees.map((wtPath) => linkSharedWorktreeDependencies(project, wtPath)));

    for (let i = 0; i < worktrees.length; i += 1) {
      expect(results[i]!.linked).toEqual(['.', 'server', 'web']);
      expect(git(worktrees[i]!, ['status', '--porcelain'])).toBe('');
    }
    const content = readFileSync(excludePath, 'utf8');
    expect(content.startsWith('# keep-me\n*.tmp\n')).toBe(true);
    expect(content.match(new RegExp(SHARED_WORKTREE_EXCLUDE_BLOCK_START, 'g'))).toHaveLength(1);
    expect(content.match(new RegExp(SHARED_WORKTREE_EXCLUDE_BLOCK_END, 'g'))).toHaveLength(1);
  });

  it('uses junction on win32 and degrades gracefully on symlink errors and unwritable info/exclude', async () => {
    const base = makeTempDir();
    const project = join(base, 'project');
    const wt = join(base, 'wt');
    mkdirSync(project);

    initRepo(project, {
      '.gitignore': 'node_modules/\n',
      'package.json': '{"name":"root"}',
      'package-lock.json': '{"lockfileVersion":3}',
    });
    writeFakeNodeModules(project, 'root');
    const wtReal = addWorktree(project, wt);

    const seenTypes: Array<'dir' | 'junction'> = [];
    const winRes = await linkSharedWorktreeDependencies(project, wtReal, {
      platform: 'win32',
      symlink: async (_target, _path, type) => {
        seenTypes.push(type);
        const err = new Error('permission denied') as NodeJS.ErrnoException;
        err.code = 'EPERM';
        throw err;
      },
    });
    expect(seenTypes).toEqual(['junction']);
    expect(winRes.linked).toEqual([]);
    expect(winRes.skipped).toEqual([{ rel: '.', reason: 'link_error', detail: 'EPERM' }]);

    // Unwritable info/exclude skips linking instead of creating an untracked symlink.
    const wt2 = addWorktree(project, join(base, 'wt2'));
    const failExcludeRes = await linkSharedWorktreeDependencies(project, wt2, {
      checkIgnored: async (_wt, relPath) => relPath.endsWith('/'),
      resolveCommonGitDir: async () => {
        const roDir = join(base, 'ro-git');
        mkdirSync(join(roDir, 'info'), { recursive: true });
        chmodSync(join(roDir, 'info'), 0o555);
        return roDir;
      },
    });
    // Restore mode immediately so cleanup succeeds; note root UID ignores chmod 0o555 so guard assertion.
    const roInfo = join(base, 'ro-git', 'info');
    chmodSync(roInfo, 0o755);
    if (process.getuid?.() !== 0) {
      expect(failExcludeRes.linked).toEqual([]);
      expect(failExcludeRes.skipped).toEqual([{ rel: '.', reason: 'exclude_failed' }]);
      expect(existsSync(join(wt2, 'node_modules'))).toBe(false);
    }
  });

  it('stripHeavyIgnoredDirs unlinks the excluded symlink without touching projectRoot/node_modules', async () => {
    const base = makeTempDir();
    const project = join(base, 'project');
    const wt = join(base, 'wt');
    mkdirSync(project);

    initRepo(project, {
      '.gitignore': 'node_modules/\n',
      'package.json': '{"name":"root"}',
      'package-lock.json': '{"lockfileVersion":3}',
      'server/package.json': '{"name":"server"}',
      'server/package-lock.json': '{"lockfileVersion":3}',
    });
    writeFakeNodeModules(project, 'root-keep');
    writeFakeNodeModules(join(project, 'server'), 'server-keep');
    const wtReal = addWorktree(project, wt);

    const linked = await linkSharedWorktreeDependencies(project, wtReal);
    expect(linked.linked).toEqual(['.', 'server']);
    expect(readlinkSync(join(wtReal, 'node_modules'))).toBe(realpathSync(join(project, 'node_modules')));

    const stripped = await stripHeavyIgnoredDirs(wtReal);
    expect(stripped.ok).toBe(true);
    expect(stripped.removed.sort()).toEqual(['node_modules', 'server/node_modules']);
    expect(existsSync(join(wtReal, 'node_modules'))).toBe(false);
    expect(existsSync(join(wtReal, 'server', 'node_modules'))).toBe(false);

    // Main checkout node_modules must be completely untouched.
    expect(readFileSync(join(project, 'node_modules', 'fake-pkg', 'index.js'), 'utf8')).toContain('root-keep');
    expect(readFileSync(join(project, 'server', 'node_modules', 'fake-pkg', 'index.js'), 'utf8')).toContain('server-keep');
  });

  it('provisionTaskPairWorkspace auto-links on creation and stays ok if linking throws', async () => {
    const base = makeTempDir();
    const project = join(base, 'project');
    const worktreesRoot = join(base, 'worktrees');
    const worksRoot = join(base, 'works');
    mkdirSync(project);

    initRepo(project, {
      '.gitignore': 'node_modules/\n',
      'package.json': '{"name":"root"}',
      'package-lock.json': '{"lockfileVersion":3}',
    });
    writeFakeNodeModules(project, 'e2e');

    const env = { ...process.env, IMCODES_WORKTREES_ROOT: worktreesRoot, IMCODES_WORKS_ROOT: worksRoot };
    const pair: TaskPairState = {
      taskId: 'tsk_wtdeps1',
      title: 'Test deps link',
      status: 'working',
      executor: 'deck_sub_wtdepsexec',
      auditor: 'none',
      blocking: ['P0'],
      round: 0,
      flags: [],
      workspaceKind: 'worktree',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as unknown as TaskPairState;

    const first = await provisionTaskPairWorkspace('wtdepsproj', pair, { env, projectRootOf: () => project });
    expect(first.ok, first.ok ? '' : first.detail).toBe(true);
    if (!first.ok) throw new Error(first.detail);
    expect(lstatSync(join(first.path, 'node_modules')).isSymbolicLink()).toBe(true);
    expect(git(first.path, ['status', '--porcelain'])).toBe('');

    const hint = buildExecutorPairBrief({
      ...pair,
      workspace: { kind: 'worktree', path: first.path, base: first.base, status: 'active', createdAt: Date.now() },
    });
    expect(hint).toContain('rm node_modules');

    const pair2: TaskPairState = { ...pair, taskId: 'tsk_wtdeps2' };
    const second = await provisionTaskPairWorkspace('wtdepsproj', pair2, {
      env,
      projectRootOf: () => project,
      linkSharedDeps: async () => { throw new Error('simulated link crash'); },
    });
    expect(second.ok).toBe(true);
  });

  it('skips symlink creation and rolls back info/exclude when a higher-priority negation rule overrides it', async () => {
    const base = makeTempDir();
    const project = join(base, 'project');
    const wt = join(base, 'wt');
    mkdirSync(project);

    initRepo(project, {
      '.gitignore': '!/node_modules\nnode_modules/\n',
      'package.json': '{"name":"root"}',
      'package-lock.json': '{"lockfileVersion":3}',
      'server/package.json': '{"name":"server"}',
      'server/package-lock.json': '{"lockfileVersion":3}',
    });
    writeFakeNodeModules(project, 'root');
    writeFakeNodeModules(join(project, 'server'), 'server');
    const excludePath = join(project, '.git', 'info', 'exclude');
    writeFileSync(excludePath, '# user-line\n', 'utf8');

    const wtReal = addWorktree(project, wt);
    const res = await linkSharedWorktreeDependencies(project, wtReal);

    expect(res.linked).toEqual(['server']);
    expect(res.skipped).toEqual([
      { rel: '.', reason: 'not_ignored', detail: 'negated_by_ignore_rule' },
    ]);
    expect(existsSync(join(wtReal, 'node_modules'))).toBe(false);
    expect(lstatSync(join(wtReal, 'server', 'node_modules')).isSymbolicLink()).toBe(true);
    expect(git(wtReal, ['status', '--porcelain'])).toBe('');

    const excludeAfter = readFileSync(excludePath, 'utf8');
    expect(excludeAfter.startsWith('# user-line\n')).toBe(true);
    expect(excludeAfter).toContain('/server/node_modules');
    expect(excludeAfter).not.toMatch(/^\/node_modules$/m);
  });

  it('matches only standalone paired exclude markers, preserves comments containing marker text, and rejects newline paths', async () => {
    const base = makeTempDir();
    const project = join(base, 'project');
    const wt1 = join(base, 'wt1');
    const wt2 = join(base, 'wt2');
    mkdirSync(project);

    initRepo(project, {
      '.gitignore': 'node_modules/\n',
      'package.json': '{"name":"root"}',
      'package-lock.json': '{"lockfileVersion":3}',
      'bad\ndir/package.json': '{"name":"bad"}',
      'bad\ndir/package-lock.json': '{"lockfileVersion":3}',
    });
    writeFakeNodeModules(project, 'root');
    writeFakeNodeModules(join(project, 'bad\ndir'), 'bad');

    // (a) Comment lines containing marker substrings must survive untouched; newline dir must be rejected.
    const excludePath = join(project, '.git', 'info', 'exclude');
    const commentContent = [
      `# doc note mentioning ${SHARED_WORKTREE_EXCLUDE_BLOCK_START}`,
      '*.keep-between-comments',
      `# doc note mentioning ${SHARED_WORKTREE_EXCLUDE_BLOCK_END}`,
      '',
    ].join('\n');
    writeFileSync(excludePath, commentContent, 'utf8');

    const wt1Real = addWorktree(project, wt1);
    const res1 = await linkSharedWorktreeDependencies(project, wt1Real);
    expect(res1.linked).toEqual(['.']);
    expect(res1.skipped).toEqual([{ rel: 'bad\ndir', reason: 'invalid_path' }]);
    const after1 = readFileSync(excludePath, 'utf8');
    expect(after1.startsWith(commentContent)).toBe(true);
    expect(after1).not.toContain('bad\ndir');
    expect(git(wt1Real, ['status', '--porcelain'])).toBe('');

    // (b) Malformed (unclosed) standalone marker block must fail closed without touching info/exclude.
    const malformed = `${SHARED_WORKTREE_EXCLUDE_BLOCK_START}\n/stale\n# user line\n`;
    writeFileSync(excludePath, malformed, 'utf8');
    const wt2Real = addWorktree(project, wt2);
    const res2 = await linkSharedWorktreeDependencies(project, wt2Real);
    expect(res2.linked).toEqual([]);
    expect(res2.skipped).toEqual(expect.arrayContaining([
      { rel: '.', reason: 'exclude_failed', detail: 'malformed_exclude_block' },
    ]));
    expect(readFileSync(excludePath, 'utf8')).toBe(malformed);
    expect(existsSync(join(wt2Real, 'node_modules'))).toBe(false);
  });

  it('never steals an existing exclude lock by age and fails open without modifying info/exclude', async () => {
    const base = makeTempDir();
    const project = join(base, 'project');
    const wt = join(base, 'wt');
    mkdirSync(project);

    initRepo(project, {
      '.gitignore': 'node_modules/\n',
      'package.json': '{"name":"root"}',
      'package-lock.json': '{"lockfileVersion":3}',
    });
    writeFakeNodeModules(project, 'root');
    const excludePath = join(project, '.git', 'info', 'exclude');
    const initialExclude = '# held-by-other-writer\n';
    writeFileSync(excludePath, initialExclude, 'utf8');

    const lockPath = join(project, '.git', 'info', 'exclude.imcodes.lock');
    const foreignLockBody = JSON.stringify({ pid: 999999, token: 'other-holder-token', at: Date.now() - 3_600_000 });
    writeFileSync(lockPath, foreignLockBody, 'utf8');
    const oneHourAgo = new Date(Date.now() - 3_600_000);
    utimesSync(lockPath, oneHourAgo, oneHourAgo);

    const wtReal = addWorktree(project, wt);
    const res = await linkSharedWorktreeDependencies(project, wtReal);

    expect(res.linked).toEqual([]);
    expect(res.skipped).toEqual([{ rel: '.', reason: 'exclude_failed' }]);
    expect(existsSync(join(wtReal, 'node_modules'))).toBe(false);
    expect(readFileSync(excludePath, 'utf8')).toBe(initialExclude);
    // The existing lock file must remain intact and owned by the original holder.
    expect(existsSync(lockPath)).toBe(true);
    expect(readFileSync(lockPath, 'utf8')).toBe(foreignLockBody);
  });

  it('re-verifies source and target parent identity right before symlink to block TOCTOU swaps', async () => {
    const base = makeTempDir();
    const project = join(base, 'project');
    const outside = join(base, 'outside');
    const wt = join(base, 'wt');
    mkdirSync(project);
    mkdirSync(outside);

    initRepo(project, {
      '.gitignore': 'node_modules\n',
      'web/package.json': '{"name":"web"}',
      'web/package-lock.json': '{"lockfileVersion":3}',
      'server/package.json': '{"name":"server"}',
      'server/package-lock.json': '{"lockfileVersion":3}',
    });
    writeFakeNodeModules(join(project, 'web'), 'web');
    writeFakeNodeModules(join(project, 'server'), 'server');
    const wtReal = addWorktree(project, wt);

    let swappedWeb = false;
    let swappedServer = false;
    const res = await linkSharedWorktreeDependencies(project, wtReal, {
      checkIgnored: async (_wt, relPath) => {
        if (!swappedWeb && relPath === 'web/node_modules') {
          swappedWeb = true;
          rmSync(join(wtReal, 'web'), { recursive: true, force: true });
          symlinkSync(outside, join(wtReal, 'web'), 'dir');
        }
        if (!swappedServer && relPath === 'server/node_modules') {
          swappedServer = true;
          const serverNm = join(project, 'server', 'node_modules');
          const moved = join(base, 'moved-server-nm');
          rmSync(serverNm, { recursive: true, force: true });
          mkdirSync(moved, { recursive: true });
          symlinkSync(moved, serverNm, 'dir');
        }
        return true;
      },
    });

    expect(res.linked).toEqual([]);
    expect(res.skipped).toEqual(expect.arrayContaining([
      { rel: 'web', reason: 'worktree_symlink_escape' },
      { rel: 'server', reason: 'source_not_dir' },
    ]));
    expect(existsSync(join(outside, 'node_modules'))).toBe(false);
  });

  it('serializes concurrent worktrees so one cannot link against a speculative exclude rule rolled back by another', async () => {
    const base = makeTempDir();
    const project = join(base, 'project');
    mkdirSync(project);

    const normalRev = initRepo(project, {
      '.gitignore': 'node_modules/\n',
      'package.json': '{"name":"root"}',
      'package-lock.json': '{"lockfileVersion":3}',
    });
    git(project, ['checkout', '-b', 'negated']);
    writeFileSync(join(project, '.gitignore'), '!/node_modules\nnode_modules/\n', 'utf8');
    git(project, ['add', '.gitignore']);
    git(project, ['commit', '-m', 'negate node_modules symlink']);
    const negatedRev = git(project, ['rev-parse', 'HEAD']);
    git(project, ['checkout', 'main']);
    writeFakeNodeModules(project, 'root');

    const wtA = addWorktree(project, join(base, 'wt-negated'), negatedRev);
    const wtB = addWorktree(project, join(base, 'wt-normal'), normalRev);
    const excludePath = join(project, '.git', 'info', 'exclude');
    const realCheckIgnored = (wtPath: string, relPath: string): Promise<boolean | undefined> => new Promise((resolvePromise) => {
      try {
        execFileSync('git', ['--no-optional-locks', '-C', wtPath, 'check-ignore', '-q', '--', relPath]);
        resolvePromise(true);
      } catch (error) {
        const status = (error as { status?: number }).status;
        resolvePromise(status === 1 ? false : undefined);
      }
    });

    let bStarted = false;
    let bRanDuringSpeculativeWrite = false;
    let aSpeculativeActive = false;
    let promiseB: Promise<Awaited<ReturnType<typeof linkSharedWorktreeDependencies>>> | undefined;

    const resA = await linkSharedWorktreeDependencies(project, wtA, {
      checkIgnored: async (wtPath, relPath) => {
        const ignored = await realCheckIgnored(wtPath, relPath);
        if (
          !bStarted
          && relPath === 'node_modules'
          && existsSync(excludePath)
          && readFileSync(excludePath, 'utf8').includes('/node_modules')
        ) {
          bStarted = true;
          aSpeculativeActive = true;
          promiseB = linkSharedWorktreeDependencies(project, wtB, {
            checkIgnored: async (bWt, bRel) => {
              if (aSpeculativeActive) bRanDuringSpeculativeWrite = true;
              return realCheckIgnored(bWt, bRel);
            },
          });
          // Give B time to contend on the lock while A still holds its speculative write.
          await new Promise((r) => setTimeout(r, 80));
          aSpeculativeActive = false;
        }
        return ignored;
      },
    });

    expect(bStarted).toBe(true);
    const resB = await promiseB!;
    expect(bRanDuringSpeculativeWrite).toBe(false);
    expect(resA.linked).toEqual([]);
    expect(resA.skipped).toEqual([{ rel: '.', reason: 'not_ignored', detail: 'negated_by_ignore_rule' }]);
    expect(resB.linked).toEqual(['.']);
    expect(existsSync(join(wtA, 'node_modules'))).toBe(false);
    expect(lstatSync(join(wtB, 'node_modules')).isSymbolicLink()).toBe(true);
    // Both worktrees must remain completely clean after A's rollback and B's commit.
    expect(git(wtA, ['status', '--porcelain'])).toBe('');
    expect(git(wtB, ['status', '--porcelain'])).toBe('');
  });
});
