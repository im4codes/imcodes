import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface TaskPairGitTemplate {
  readonly root: string;
  readonly origin: string;
  readonly project: string;
  materialize(targetBase: string, projectDirName?: string): { origin: string; project: string };
  cleanup(): void;
}

/**
 * Builds a bare `origin.git` + initialized `project` repository once (for `beforeAll`)
 * so `beforeEach` can clone an isolated per-test copy via `cpSync` + a single
 * `git remote set-url` instead of spawning 10 git subprocesses per test.
 */
export function createTaskPairGitTemplate(prefix = 'imcodes-pair-git-tpl-'): TaskPairGitTemplate {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const origin = join(root, 'origin.git');
  const project = join(root, 'project');
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

  try {
    execFileSync('git', ['init', '-q', '--bare', origin]);
    execFileSync('git', ['init', '-q', project]);
    git(project, 'config', 'user.email', 'test@example.invalid');
    git(project, 'config', 'user.name', 'Test');
    writeFileSync(join(project, 'README.md'), 'hello\n');
    git(project, 'add', '-A');
    git(project, 'commit', '-qm', 'base');
    git(project, 'remote', 'add', 'origin', origin);
    git(project, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
    git(project, 'push', '-q', 'origin', 'HEAD:refs/heads/dev');
    git(project, 'fetch', '-q', 'origin');
  } catch (err) {
    rmSync(root, { recursive: true, force: true });
    throw err;
  }

  return {
    root,
    origin,
    project,
    materialize(targetBase: string, projectDirName = 'project') {
      const targetOrigin = join(targetBase, 'origin.git');
      const targetProject = join(targetBase, projectDirName);
      cpSync(origin, targetOrigin, { recursive: true });
      cpSync(project, targetProject, { recursive: true });
      git(targetProject, 'remote', 'set-url', 'origin', targetOrigin);
      return { origin: targetOrigin, project: targetProject };
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}
