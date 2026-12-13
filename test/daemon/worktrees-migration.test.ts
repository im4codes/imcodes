import { execFile, execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskPairStore } from '../../src/daemon/task-pairs/store.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');

const cleanupDirs: string[] = [];
const spawnChildren: Array<ReturnType<typeof spawn>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

function runCliSubprocess(
  args: string[],
  envOverrides: Record<string, string | undefined>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const env = { ...process.env };
    for (const [k, v] of Object.entries(envOverrides)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    const child = execFile(
      process.execPath,
      ['--import', 'tsx', resolve('src/index.ts'), ...args],
      { env, timeout: 60_000 },
      (error, stdout, stderr) => {
        done({
          code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
          stdout,
          stderr,
        });
      },
    );
    child.stdin?.end();
  });
}

async function killAndWaitChildExit(
  child: ReturnType<typeof spawn> | undefined,
  timeoutMs = 2_000,
): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolveExit) => {
    const timer = setTimeout(resolveExit, timeoutMs);
    const finish = () => {
      clearTimeout(timer);
      child.off('exit', finish);
      child.off('close', finish);
      resolveExit();
    };
    child.once('exit', finish);
    child.once('close', finish);
    try {
      child.kill('SIGKILL');
    } catch {
      finish();
    }
  });
}

async function runCrashMigrationScript(
  script: string,
  envVars: { home: string; stateDir: string },
): Promise<void> {
  const exit = await new Promise<{ code: number; stderr: string }>((done) => {
    const child = execFile(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', script],
      {
        env: {
          ...process.env,
          HOME: envVars.home,
          IMCODES_HOME: envVars.stateDir,
          IMCODES_WORKTREES_ROOT: '',
        },
        timeout: 30_000,
      },
      (error, _stdout, stderr) => {
        const code = error && typeof error.code === 'number' ? error.code : (error ? 1 : 0);
        done({ code, stderr: String(stderr ?? '') });
      },
    );
    child.stdin?.end();
  });
  expect(exit.code, exit.stderr).toBe(89);
}

function createSampleGitRepoWithWorktree(baseDir: string, worktreesRoot: string, opts?: {
  projectName?: string;
  sessionName?: string;
  taskId?: string;
  withSymlink?: boolean;
}) {
  const projectName = opts?.projectName ?? 'myproj';
  const sessionName = opts?.sessionName ?? 'deck_sub_exec1';
  const taskId = opts?.taskId ?? 'tsk_mig1';
  const mainRepo = join(baseDir, projectName);
  mkdirSync(mainRepo, { recursive: true });
  runGit(mainRepo, ['init']);
  runGit(mainRepo, ['config', 'user.email', 'test@example.com']);
  runGit(mainRepo, ['config', 'user.name', 'Test User']);
  writeFileSync(join(mainRepo, 'README.md'), '# sample\n', 'utf8');
  runGit(mainRepo, ['add', 'README.md']);
  runGit(mainRepo, ['commit', '-m', 'init']);
  const baseSha = runGit(mainRepo, ['rev-parse', 'HEAD']);

  const assignmentId = `pair_${taskId}`;
  const asgDir = join(worktreesRoot, projectName, sessionName, assignmentId);
  const repoPath = join(asgDir, 'repo');
  mkdirSync(asgDir, { recursive: true });
  runGit(mainRepo, ['worktree', 'add', '-b', `pair-${taskId}`, repoPath, baseSha]);

  // Add local commit + uncommitted dirty file + optional relative symlink inside worktree.
  writeFileSync(join(repoPath, 'committed.txt'), 'committed change\n', 'utf8');
  runGit(repoPath, ['add', 'committed.txt']);
  runGit(repoPath, ['commit', '-m', 'pair commit']);
  const headSha = runGit(repoPath, ['rev-parse', 'HEAD']);
  writeFileSync(join(repoPath, 'uncommitted.txt'), 'dirty working file\n', 'utf8');
  if (opts?.withSymlink && process.platform !== 'win32') {
    symlinkSync('committed.txt', join(repoPath, 'link.txt'));
  }

  const metadataPath = join(asgDir, 'metadata.json');
  writeFileSync(
    metadataPath,
    JSON.stringify({
      taskId,
      assignmentId,
      sessionName,
      baseRevision: baseSha,
      repoPath,
      createdAt: new Date().toISOString(),
    }),
    'utf8',
  );

  return { mainRepo, asgDir, repoPath, metadataPath, baseSha, headSha, taskId, projectName, sessionName, assignmentId };
}

beforeEach(() => {
  vi.resetModules();
});

afterEach(async () => {
  await Promise.all(spawnChildren.splice(0).map((child) => killAndWaitChildExit(child)));
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('daemon.worktreesRoot config & resolution', () => {
  it('applies IMCODES_WORKTREES_ROOT > config.yaml daemon.worktreesRoot > imcodesStateDir/worktrees and isolates by IMCODES_HOME', async () => {
    const home = makeTempDir('imcodes-wt-cfg-');
    const stateA = join(home, 'state-a');
    const stateB = join(home, 'state-b');
    const customA = join(home, 'disk-a', 'worktrees');
    const envDir = join(home, 'env-wt');

    mkdirSync(stateA, { recursive: true });
    mkdirSync(stateB, { recursive: true });
    mkdirSync(customA, { recursive: true });

    writeFileSync(
      join(stateA, 'config.yaml'),
      '# keep header\ndaemon:\n  autoUpgrade: true\n  worktreesRoot: ' + customA + '\n',
      { encoding: 'utf8', mode: 0o640 },
    );

    vi.stubEnv('HOME', home);
    vi.stubEnv('IMCODES_HOME', stateA);
    vi.stubEnv('IMCODES_WORKTREES_ROOT', '');
    delete process.env['IMCODES_WORKTREES_ROOT'];

    const { resolveSupervisionWorktreesRoot } = await import('../../src/daemon/supervision-worktree-inspector.js');
    const { defaultWorktreesRoot } = await import('../../src/daemon/supervision-worktree-gc.js');
    const { getWorktreesRootStatus, setDaemonWorktreesRoot } = await import('../../src/config.js');

    // Configured in stateA overrides default
    expect(resolveSupervisionWorktreesRoot()).toBe(customA);
    expect(defaultWorktreesRoot()).toBe(customA);

    // Scoped stateB with no config.yaml never leaks host or stateA config
    const envB: NodeJS.ProcessEnv = { ...process.env, IMCODES_HOME: stateB };
    expect(resolveSupervisionWorktreesRoot(envB)).toBe(join(stateB, 'worktrees'));
    expect(defaultWorktreesRoot(envB)).toBe(join(stateB, 'worktrees'));

    // Env override beats config.yaml
    const envWithOverride: NodeJS.ProcessEnv = { ...process.env, IMCODES_WORKTREES_ROOT: envDir };
    expect(resolveSupervisionWorktreesRoot(envWithOverride)).toBe(envDir);
    expect(defaultWorktreesRoot(envWithOverride)).toBe(envDir);
    expect(getWorktreesRootStatus(envWithOverride).overriddenByEnv).toBe(true);
    expect(getWorktreesRootStatus(envWithOverride).source).toBe('env');

    // Live pickup when config.yaml updates without daemon restart, preserving comments & permissions
    const nextCustom = join(home, 'disk-b', 'wt');
    const status = setDaemonWorktreesRoot(nextCustom);
    expect(status.configured).toBe(nextCustom);
    expect(status.effectiveRoot).toBe(nextCustom);
    expect(existsSync(nextCustom)).toBe(true);
    expect(resolveSupervisionWorktreesRoot()).toBe(nextCustom);
    expect(defaultWorktreesRoot()).toBe(nextCustom);

    const yamlText = readFileSync(join(stateA, 'config.yaml'), 'utf8');
    expect(yamlText).toContain('# keep header');
    expect(yamlText).toContain('autoUpgrade: true');
    if (process.platform !== 'win32') {
      expect(lstatSync(join(stateA, 'config.yaml')).mode & 0o777).toBe(0o640);
    }

    // Reset restores default
    const resetStatus = setDaemonWorktreesRoot(null);
    expect(resetStatus.configured).toBeNull();
    expect(resetStatus.effectiveRoot).toBe(join(stateA, 'worktrees'));
    expect(resolveSupervisionWorktreesRoot()).toBe(join(stateA, 'worktrees'));
  });

  it('rejects symlinks, non-directories, and relative paths for daemon.worktreesRoot', async () => {
    const home = makeTempDir('imcodes-wt-invalid-');
    const stateDir = join(home, 'state');
    const realTarget = join(home, 'real-dir');
    const linkTarget = join(home, 'link-dir');
    const fileTarget = join(home, 'plain-file');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(realTarget, { recursive: true });
    writeFileSync(fileTarget, 'not a dir', 'utf8');
    if (process.platform !== 'win32') {
      symlinkSync(realTarget, linkTarget);
    }

    vi.stubEnv('HOME', home);
    vi.stubEnv('IMCODES_HOME', stateDir);
    vi.stubEnv('IMCODES_WORKTREES_ROOT', '');
    delete process.env['IMCODES_WORKTREES_ROOT'];

    const { setDaemonWorktreesRoot, getWorktreesRootConfigStatusSync } = await import('../../src/config.js');
    expect(() => setDaemonWorktreesRoot('relative/worktrees')).toThrow(/absolute/i);
    expect(() => setDaemonWorktreesRoot(fileTarget)).toThrow(/not a directory/i);
    if (process.platform !== 'win32') {
      expect(() => setDaemonWorktreesRoot(linkTarget)).toThrow(/symlink/i);
    }

    // Malformed / invalid YAML sync reader safely falls back to null (default) instead of crashing
    writeFileSync(join(stateDir, 'config.yaml'), 'daemon:\n  worktreesRoot: relative/garbage\n', 'utf8');
    expect(getWorktreesRootConfigStatusSync()).toBeNull();
    if (process.platform !== 'win32') {
      writeFileSync(join(stateDir, 'config.yaml'), `daemon:\n  worktreesRoot: ${linkTarget}\n`, 'utf8');
      expect(getWorktreesRootConfigStatusSync()).toBeNull();
    }
  });

  it('supports `imcodes config worktrees` CLI set, status, --json, and --reset', async () => {
    const home = makeTempDir('imcodes-wt-cli-cfg-');
    const stateDir = join(home, 'state');
    const customDir = join(home, 'external-wt');
    const env = {
      HOME: home,
      USERPROFILE: home,
      IMCODES_HOME: stateDir,
      IMCODES_WORKTREES_ROOT: undefined,
    };

    const setRes = await runCliSubprocess(['config', 'worktrees', customDir, '--json'], env);
    expect(setRes.code).toBe(0);
    const setJson = JSON.parse(setRes.stdout);
    expect(setJson.configured).toBe(customDir);
    expect(setJson.effectiveRoot).toBe(customDir);
    expect(setJson.source).toBe('config');
    expect(existsSync(customDir)).toBe(true);

    const statusRes = await runCliSubprocess(['config', 'worktrees'], env);
    expect(statusRes.code).toBe(0);
    expect(statusRes.stdout).toContain(customDir);

    const resetRes = await runCliSubprocess(['config', 'worktrees', '--reset', '--json'], env);
    expect(resetRes.code).toBe(0);
    const resetJson = JSON.parse(resetRes.stdout);
    expect(resetJson.configured).toBeNull();
    expect(resetJson.effectiveRoot).toBe(join(stateDir, 'worktrees'));
  });
});

describe('migrateDaemonWorktrees & CLI `imcodes worktrees migrate`', () => {
  it('migrates git worktrees, uncommitted edits, metadata.json, task-pairs.sqlite, and config.yaml (dry-run untouched, then apply)', async () => {
    const home = makeTempDir('imcodes-wt-mig-');
    const stateDir = join(home, 'state');
    const sourceRoot = join(stateDir, 'worktrees');
    const targetRoot = join(home, 'external-disk', 'worktrees');
    mkdirSync(sourceRoot, { recursive: true });

    vi.stubEnv('HOME', home);
    vi.stubEnv('IMCODES_HOME', stateDir);
    vi.stubEnv('IMCODES_WORKTREES_ROOT', '');
    delete process.env['IMCODES_WORKTREES_ROOT'];

    const sample = createSampleGitRepoWithWorktree(home, sourceRoot, { withSymlink: true });

    // Seed task-pairs.sqlite with matching workspace.path and material.worktree plus an unrelated dir pair
    const store = new TaskPairStore(join(stateDir, 'task-pairs.sqlite'));
    const emptyLiveness = { silenceExecutor: 0, silenceAuditor: 0, progressExecutorAt: 0, progressAuditorAt: 0, lastTickAt: 0, notified: [] };
    store.savePair(
      join(home, sample.projectName),
      {
        taskId: sample.taskId,
        brain: 'deck_brain',
        executor: sample.sessionName,
        auditor: 'none',
        title: 'Migrate worktree pair',
        status: 'working',
        flags: [],
        flagSides: {},
        round: 1,
        blocking: ['P0'],
        previousAuditors: [],
        workspace: {
          kind: 'worktree',
          path: sample.repoPath,
          base: sample.baseSha,
          branch: `pair-${sample.taskId}`,
          status: 'active',
        },
        material: {
          worktree: sample.repoPath,
          head: sample.headSha,
          base: sample.baseSha,
          at: Date.now(),
        },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { liveness: emptyLiveness },
    );
    store.savePair(
      join(home, sample.projectName),
      {
        taskId: 'tsk_dir_only',
        brain: 'deck_brain',
        executor: sample.sessionName,
        auditor: 'none',
        title: 'Task dir pair untouched',
        status: 'working',
        flags: [],
        flagSides: {},
        round: 1,
        blocking: ['P0'],
        previousAuditors: [],
        workspace: {
          kind: 'dir',
          path: join(stateDir, 'works', sample.projectName, 'tsk_dir_only'),
          status: 'active',
        },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { liveness: emptyLiveness },
    );
    store.close();

    const { migrateDaemonWorktrees } = await import('../../src/daemon/worktrees-migration.js');
    const { resolveSupervisionWorktreesRoot } = await import('../../src/daemon/supervision-worktree-inspector.js');

    // 1. Dry-run performs zero mutations
    const dry = await migrateDaemonWorktrees({ targetRoot, dryRun: true });
    expect(dry.ok).toBe(true);
    expect(dry.dryRun).toBe(true);
    expect(dry.discovered).toBe(1);
    expect(dry.migrated).toHaveLength(0);
    expect(dry.dbUpdatedPairs).toBe(0);
    expect(dry.configUpdated).toBe(false);
    expect(existsSync(targetRoot)).toBe(false);
    expect(existsSync(sample.repoPath)).toBe(true);
    expect(existsSync(join(stateDir, 'config.yaml'))).toBe(false);

    // 2. Real migration relocates worktree, metadata, DB paths, and config.yaml
    const res = await migrateDaemonWorktrees({ targetRoot });
    expect(res.ok).toBe(true);
    expect(res.blocked).toBe(false);
    expect(res.discovered).toBe(1);
    expect(res.migrated).toHaveLength(1);
    expect(res.failed).toHaveLength(0);
    expect(res.dbUpdatedPairs).toBe(1);
    expect(res.configUpdated).toBe(true);

    const movedRepo = res.migrated[0]!.dstRepo;
    expect(existsSync(sample.repoPath)).toBe(false);
    expect(existsSync(movedRepo)).toBe(true);
    expect(readFileSync(join(movedRepo, 'uncommitted.txt'), 'utf8')).toBe('dirty working file\n');
    expect(runGit(movedRepo, ['rev-parse', 'HEAD'])).toBe(sample.headSha);
    if (process.platform !== 'win32') {
      expect(readlinkSync(join(movedRepo, 'link.txt'))).toBe('committed.txt');
    }

    // Verify git worktree list in main repo resolves cleanly to new location
    const worktreeList = runGit(sample.mainRepo, ['worktree', 'list', '--porcelain']);
    expect(worktreeList).toContain(realpathSync(movedRepo));
    expect(worktreeList).not.toContain(sample.repoPath);

    // Verify metadata.json updated
    const movedMeta = JSON.parse(readFileSync(join(targetRoot, sample.projectName, sample.sessionName, sample.assignmentId, 'metadata.json'), 'utf8'));
    expect(movedMeta.repoPath).toBe(movedRepo);

    // Verify task-pairs.sqlite updated matching pair only
    const verifyStore = new TaskPairStore(join(stateDir, 'task-pairs.sqlite'));
    const migratedPair = verifyStore.getPair(join(home, sample.projectName), sample.taskId)!;
    const untouchedPair = verifyStore.getPair(join(home, sample.projectName), 'tsk_dir_only')!;
    expect(migratedPair.state.workspace?.path).toBe(movedRepo);
    expect(migratedPair.state.material?.worktree).toBe(movedRepo);
    expect(untouchedPair.state.workspace?.path).toBe(join(stateDir, 'works', sample.projectName, 'tsk_dir_only'));
    verifyStore.close();

    // Verify live resolver picked up new worktreesRoot immediately
    expect(resolveSupervisionWorktreesRoot()).toBe(targetRoot);
  });

  it('supports cross-device fallback (copy + symlink preserve + git worktree repair) when direct move fails', async () => {
    const home = makeTempDir('imcodes-wt-exdev-');
    const stateDir = join(home, 'state');
    const sourceRoot = join(stateDir, 'worktrees');
    const targetRoot = join(home, 'volume-two', 'worktrees');
    mkdirSync(sourceRoot, { recursive: true });

    vi.stubEnv('HOME', home);
    vi.stubEnv('IMCODES_HOME', stateDir);
    vi.stubEnv('IMCODES_WORKTREES_ROOT', '');
    delete process.env['IMCODES_WORKTREES_ROOT'];

    const sample = createSampleGitRepoWithWorktree(home, sourceRoot, { withSymlink: true, taskId: 'tsk_exdev' });
    const { migrateDaemonWorktrees } = await import('../../src/daemon/worktrees-migration.js');

    const res = await migrateDaemonWorktrees(
      { targetRoot, updateConfig: false },
      { forceCrossDeviceFallback: true },
    );
    expect(res.ok).toBe(true);
    expect(res.configUpdated).toBe(false);
    expect(res.migrated).toHaveLength(1);
    expect(res.migrated[0]!.method).toBe('copy_repair');

    const movedRepo = res.migrated[0]!.dstRepo;
    expect(existsSync(sample.repoPath)).toBe(false);
    expect(readFileSync(join(movedRepo, 'uncommitted.txt'), 'utf8')).toBe('dirty working file\n');
    expect(runGit(movedRepo, ['rev-parse', 'HEAD'])).toBe(sample.headSha);
    if (process.platform !== 'win32') {
      expect(readlinkSync(join(movedRepo, 'link.txt'))).toBe('committed.txt');
    }
    const worktreeList = runGit(sample.mainRepo, ['worktree', 'list', '--porcelain']);
    expect(worktreeList).toContain(realpathSync(movedRepo));
    expect(existsSync(join(stateDir, 'config.yaml'))).toBe(false);
  });

  it('refuses symlink, same path, nested paths, live daemon, active process inside repo, and GC lock before mutating', async () => {
    const home = makeTempDir('imcodes-wt-guards-');
    const stateDir = join(home, 'state');
    const sourceRoot = join(stateDir, 'worktrees');
    const realOther = join(home, 'real-other');
    const linkOther = join(home, 'link-other');
    mkdirSync(sourceRoot, { recursive: true });
    mkdirSync(realOther, { recursive: true });
    if (process.platform !== 'win32') {
      symlinkSync(realOther, linkOther);
    }

    vi.stubEnv('HOME', home);
    vi.stubEnv('IMCODES_HOME', stateDir);
    vi.stubEnv('IMCODES_WORKTREES_ROOT', '');
    delete process.env['IMCODES_WORKTREES_ROOT'];

    const sample = createSampleGitRepoWithWorktree(home, sourceRoot, { taskId: 'tsk_guard' });
    const { migrateDaemonWorktrees } = await import('../../src/daemon/worktrees-migration.js');

    // Same path
    await expect(migrateDaemonWorktrees({ targetRoot: sourceRoot })).rejects.toThrow(/same/i);
    // Target inside source
    await expect(migrateDaemonWorktrees({ targetRoot: join(sourceRoot, 'nested') })).rejects.toThrow(/inside source/i);
    // Source inside target
    await expect(migrateDaemonWorktrees({ targetRoot: stateDir })).rejects.toThrow(/inside target/i);
    // Symlink target
    if (process.platform !== 'win32') {
      await expect(migrateDaemonWorktrees({ targetRoot: linkOther })).rejects.toThrow(/symbolic link/i);
    }

    const validTarget = join(home, 'target-clean');

    // Real process holding cwd inside worktree blocks migration cleanly (POSIX)
    if (process.platform !== 'win32') {
      const sleeper = spawn('sleep', ['30'], { cwd: sample.repoPath, stdio: 'ignore' });
      spawnChildren.push(sleeper);
      // Give kernel a brief moment to settle cwd
      await new Promise((r) => setTimeout(r, 150));

      const procBlocked = await migrateDaemonWorktrees({ targetRoot: validTarget });
      expect(procBlocked.ok).toBe(false);
      expect(procBlocked.blocked).toBe(true);
      expect(procBlocked.blockers.some((b) => b.kind === 'process_inside' && b.pid === sleeper.pid)).toBe(true);
      expect(existsSync(validTarget)).toBe(false);
      expect(existsSync(sample.repoPath)).toBe(true);
      sleeper.kill('SIGKILL');
    }

    // Live daemon blocker refuses apply, dry-run reports it without failing
    const daemonBlocked = await migrateDaemonWorktrees(
      { targetRoot: validTarget },
      { isDaemonRunning: () => ({ running: true, pid: 42424 }) },
    );
    expect(daemonBlocked.ok).toBe(false);
    expect(daemonBlocked.blocked).toBe(true);
    expect(daemonBlocked.blockers.some((b) => b.kind === 'daemon_running' && b.pid === 42424)).toBe(true);
    expect(existsSync(validTarget)).toBe(false);

    const dryBlocked = await migrateDaemonWorktrees(
      { targetRoot: validTarget, dryRun: true },
      { isDaemonRunning: () => ({ running: true, pid: 42424 }) },
    );
    expect(dryBlocked.ok).toBe(true);
    expect(dryBlocked.blocked).toBe(true);
    expect(dryBlocked.discovered).toBe(1);
  });

  it('executes `imcodes worktrees migrate` CLI with --dry-run, --no-config, and --json flags', async () => {
    const home = makeTempDir('imcodes-wt-cli-mig-');
    const stateDir = join(home, 'state');
    const sourceRoot = join(stateDir, 'worktrees');
    const targetRoot = join(home, 'cli-target');
    mkdirSync(sourceRoot, { recursive: true });

    const sample = createSampleGitRepoWithWorktree(home, sourceRoot, { taskId: 'tsk_climig' });
    const env = {
      HOME: home,
      USERPROFILE: home,
      IMCODES_HOME: stateDir,
      IMCODES_WORKTREES_ROOT: undefined,
    };

    const dryCli = await runCliSubprocess(['worktrees', 'migrate', targetRoot, '--dry-run', '--json'], env);
    expect(dryCli.code).toBe(0);
    const dryJson = JSON.parse(dryCli.stdout);
    expect(dryJson.dryRun).toBe(true);
    expect(dryJson.discovered).toBe(1);
    expect(existsSync(targetRoot)).toBe(false);

    const runRes = await runCliSubprocess(['worktrees', 'migrate', targetRoot, '--no-config', '--json'], env);
    expect(runRes.code).toBe(0);
    const runJson = JSON.parse(runRes.stdout);
    expect(runJson.ok).toBe(true);
    expect(runJson.configUpdated).toBe(false);
    expect(runJson.migrated).toHaveLength(1);
    expect(existsSync(sample.repoPath)).toBe(false);
    expect(existsSync(runJson.migrated[0].dstRepo)).toBe(true);
    expect(existsSync(join(stateDir, 'config.yaml'))).toBe(false);

    // Ensure chmod 0o600 isn't broken by missing config
    chmodSync(stateDir, 0o755);
  });

  it('recovers DB paths and source cleanup cleanly on retry after SQLite failure, and rolls back on metadata failure', async () => {
    const home = makeTempDir('imcodes-wt-retry-');
    const stateDir = join(home, 'state');
    const sourceRoot = join(stateDir, 'worktrees');
    const targetRoot = join(home, 'target-retry');
    mkdirSync(sourceRoot, { recursive: true });

    vi.stubEnv('HOME', home);
    vi.stubEnv('IMCODES_HOME', stateDir);
    vi.stubEnv('IMCODES_WORKTREES_ROOT', '');
    delete process.env['IMCODES_WORKTREES_ROOT'];

    const sample = createSampleGitRepoWithWorktree(home, sourceRoot, { taskId: 'tsk_retry' });
    const dbPath = join(stateDir, 'task-pairs.sqlite');
    const store = new TaskPairStore(dbPath);
    const emptyLiveness = { silenceExecutor: 0, silenceAuditor: 0, progressExecutorAt: 0, progressAuditorAt: 0, lastTickAt: 0, notified: [] };
    store.savePair(
      join(home, sample.projectName),
      {
        taskId: sample.taskId,
        brain: 'deck_brain',
        executor: sample.sessionName,
        auditor: 'none',
        title: 'Retry recovery pair',
        status: 'working',
        flags: [],
        flagSides: {},
        round: 1,
        blocking: ['P0'],
        previousAuditors: [],
        workspace: { kind: 'worktree', path: sample.repoPath, base: sample.baseSha, branch: `pair-${sample.taskId}`, status: 'active' },
        material: { worktree: sample.repoPath, head: sample.headSha, base: sample.baseSha, at: Date.now() },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { liveness: emptyLiveness },
    );
    store.close();

    // Inject SQLite UPDATE failure trigger
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`CREATE TRIGGER fail_update BEFORE UPDATE ON task_pairs BEGIN SELECT RAISE(ABORT, 'injected_sqlite_write_failure'); END;`);
    rawDb.close();

    const { migrateDaemonWorktrees } = await import('../../src/daemon/worktrees-migration.js');
    await expect(migrateDaemonWorktrees({ targetRoot })).rejects.toThrow(/injected_sqlite_write_failure/);

    // Config must NOT be updated; journal + source metadata must remain for recovery
    expect(existsSync(join(stateDir, 'config.yaml'))).toBe(false);
    expect(existsSync(join(stateDir, 'worktrees-migration-journal.json'))).toBe(true);
    expect(existsSync(sample.metadataPath)).toBe(true);

    // Mismatched target during pending journal refuses cleanly
    await expect(migrateDaemonWorktrees({ targetRoot: join(home, 'other-target') })).rejects.toThrow(/journal/i);

    // Drop trigger and retry with same target: must repair DB, remove source metadata/journal, and update config
    const fixDb = new DatabaseSync(dbPath);
    fixDb.exec('DROP TRIGGER fail_update;');
    fixDb.close();

    const retry = await migrateDaemonWorktrees({ targetRoot });
    expect(retry.ok).toBe(true);
    expect(retry.dbUpdatedPairs).toBe(1);
    expect(retry.configUpdated).toBe(true);
    expect(existsSync(join(stateDir, 'worktrees-migration-journal.json'))).toBe(false);
    expect(existsSync(sample.metadataPath)).toBe(false);

    const checkStore = new TaskPairStore(dbPath);
    const updatedPair = checkStore.getPair(join(home, sample.projectName), sample.taskId)!;
    const movedRepo = join(targetRoot, sample.projectName, sample.sessionName, sample.assignmentId, 'repo');
    expect(updatedPair.state.workspace?.path).toBe(movedRepo);
    expect(updatedPair.state.material?.worktree).toBe(movedRepo);
    checkStore.close();

    // Corrupt source metadata.json must fail repo migration, roll back repo/git registration, and never update config
    const home2 = makeTempDir('imcodes-wt-badmeta-');
    const stateDir2 = join(home2, 'state');
    const srcRoot2 = join(stateDir2, 'worktrees');
    const dstRoot2 = join(home2, 'dst2');
    mkdirSync(srcRoot2, { recursive: true });
    vi.stubEnv('HOME', home2);
    vi.stubEnv('IMCODES_HOME', stateDir2);
    const sample2 = createSampleGitRepoWithWorktree(home2, srcRoot2, { taskId: 'tsk_badmeta' });
    writeFileSync(sample2.metadataPath, '{not-valid-json', 'utf8');

    const badMetaRes = await migrateDaemonWorktrees({ targetRoot: dstRoot2 });
    expect(badMetaRes.ok).toBe(false);
    expect(badMetaRes.failed).toHaveLength(1);
    expect(badMetaRes.configUpdated).toBe(false);
    expect(existsSync(sample2.repoPath)).toBe(true);
    expect(existsSync(join(dstRoot2, sample2.projectName, sample2.sessionName, sample2.assignmentId, 'repo'))).toBe(false);
    expect(runGit(sample2.mainRepo, ['worktree', 'list', '--porcelain'])).toContain(realpathSync(sample2.repoPath));
  });

  it('allows valid ..archive names inside root while rejecting intermediate target symlinks and existing metadata.json', async () => {
    if (process.platform === 'win32') return;
    const home = makeTempDir('imcodes-wt-path-');
    const stateDir = join(home, 'state');
    const sourceRoot = join(stateDir, 'worktrees');
    mkdirSync(sourceRoot, { recursive: true });

    vi.stubEnv('HOME', home);
    vi.stubEnv('IMCODES_HOME', stateDir);
    vi.stubEnv('IMCODES_WORKTREES_ROOT', '');
    delete process.env['IMCODES_WORKTREES_ROOT'];

    // 1. Valid `..archive` directory inside sourceRoot must be discovered and migrated
    const sample = createSampleGitRepoWithWorktree(home, sourceRoot, { projectName: '..archive', taskId: 'tsk_dots' });
    const { migrateDaemonWorktrees } = await import('../../src/daemon/worktrees-migration.js');

    // 2. Intermediate symlink under targetRoot (`target/..archive -> external`) must fail with zero writes
    const externalDir = join(home, 'external-secret');
    mkdirSync(externalDir, { recursive: true });
    const targetWithLink = join(home, 'target-with-mid-link');
    mkdirSync(targetWithLink, { recursive: true });
    symlinkSync(externalDir, join(targetWithLink, '..archive'));

    await expect(migrateDaemonWorktrees({ targetRoot: targetWithLink })).rejects.toThrow(/symbolic link/i);
    expect(existsSync(join(externalDir, sample.sessionName))).toBe(false);
    expect(existsSync(sample.repoPath)).toBe(true);

    // 3. Existing metadata.json at target blocks migration cleanly without overwriting
    const targetExistingMeta = join(home, 'target-existing-meta');
    const collidingMetaPath = join(targetExistingMeta, '..archive', sample.sessionName, sample.assignmentId, 'metadata.json');
    mkdirSync(join(collidingMetaPath, '..'), { recursive: true });
    writeFileSync(collidingMetaPath, '{"sentinel":true}', 'utf8');

    const metaBlocked = await migrateDaemonWorktrees({ targetRoot: targetExistingMeta });
    expect(metaBlocked.ok).toBe(false);
    expect(metaBlocked.blocked).toBe(true);
    expect(metaBlocked.blockers.some((b) => b.kind === 'destination_exists' && b.path === collidingMetaPath)).toBe(true);
    expect(readFileSync(collidingMetaPath, 'utf8')).toBe('{"sentinel":true}');

    // 4. Clean target migrates `..archive` successfully
    const cleanTarget = join(home, 'target-dots-ok');
    const okRes = await migrateDaemonWorktrees({ targetRoot: cleanTarget });
    expect(okRes.ok).toBe(true);
    expect(okRes.migrated).toHaveLength(1);
    expect(existsSync(join(cleanTarget, '..archive', sample.sessionName, sample.assignmentId, 'repo'))).toBe(true);
  });

  it('refuses locked git worktrees without fallback copy and rolls back git backlink on copy_repair verification failure', async () => {
    const home = makeTempDir('imcodes-wt-gitrollback-');
    const stateDir = join(home, 'state');
    const sourceRoot = join(stateDir, 'worktrees');
    const targetRoot = join(home, 'target-rollback');
    mkdirSync(sourceRoot, { recursive: true });

    vi.stubEnv('HOME', home);
    vi.stubEnv('IMCODES_HOME', stateDir);
    vi.stubEnv('IMCODES_WORKTREES_ROOT', '');
    delete process.env['IMCODES_WORKTREES_ROOT'];

    const sample = createSampleGitRepoWithWorktree(home, sourceRoot, { taskId: 'tsk_lock' });
    const { migrateDaemonWorktrees } = await import('../../src/daemon/worktrees-migration.js');

    // 1. Locked worktree must be refused (even when cross-device fallback is forced) and remain untouched
    runGit(sample.mainRepo, ['worktree', 'lock', sample.repoPath]);
    const lockedRes = await migrateDaemonWorktrees(
      { targetRoot, updateConfig: false },
      { forceCrossDeviceFallback: true },
    );
    expect(lockedRes.ok).toBe(false);
    expect(lockedRes.failed).toHaveLength(1);
    expect(lockedRes.failed[0]!.error).toMatch(/locked/i);
    expect(existsSync(sample.repoPath)).toBe(true);
    expect(existsSync(join(targetRoot, sample.projectName))).toBe(false);

    // Unlock and inject post-repair verification failure: git backlink MUST roll back cleanly to srcRepo
    runGit(sample.mainRepo, ['worktree', 'unlock', sample.repoPath]);
    const repairRollbackRes = await migrateDaemonWorktrees(
      { targetRoot, updateConfig: false },
      {
        forceCrossDeviceFallback: true,
        verifyMovedWorktree: async () => {
          throw new Error('injected_post_repair_failure');
        },
      },
    );
    expect(repairRollbackRes.ok).toBe(false);
    expect(repairRollbackRes.failed).toHaveLength(1);
    expect(repairRollbackRes.failed[0]!.error).toContain('injected_post_repair_failure');
    expect(existsSync(sample.repoPath)).toBe(true);
    expect(existsSync(join(targetRoot, sample.projectName, sample.sessionName, sample.assignmentId, 'repo'))).toBe(false);
    expect(readFileSync(join(sample.repoPath, 'uncommitted.txt'), 'utf8')).toBe('dirty working file\n');
    const wtListAfterRollback = runGit(sample.mainRepo, ['worktree', 'list', '--porcelain']);
    expect(wtListAfterRollback).toContain(realpathSync(sample.repoPath));
    expect(wtListAfterRollback).not.toContain('target-rollback');
  });

  it('fails closed on unprovable process probes, pending GC journals, and concurrent migration/GC locks', async () => {
    const home = makeTempDir('imcodes-wt-locks-');
    const stateDir = join(home, 'state');
    const sourceRoot = join(stateDir, 'worktrees');
    const targetRoot = join(home, 'target-locks');
    mkdirSync(sourceRoot, { recursive: true });

    vi.stubEnv('HOME', home);
    vi.stubEnv('IMCODES_HOME', stateDir);
    vi.stubEnv('IMCODES_WORKTREES_ROOT', '');
    delete process.env['IMCODES_WORKTREES_ROOT'];

    const sample = createSampleGitRepoWithWorktree(home, sourceRoot, { taskId: 'tsk_lockchk' });
    const { migrateDaemonWorktrees } = await import('../../src/daemon/worktrees-migration.js');

    // 1. Unprovable process probe blocks apply and reports in dry-run
    const probeFailApply = await migrateDaemonWorktrees(
      { targetRoot },
      { probeProcessesInside: async () => ({ ok: false, reason: 'lsof_failed:ENOENT' }) },
    );
    expect(probeFailApply.ok).toBe(false);
    expect(probeFailApply.blocked).toBe(true);
    expect(probeFailApply.blockers.some((b) => b.kind === 'process_probe_unavailable')).toBe(true);
    expect(existsSync(targetRoot)).toBe(false);

    const probeFailDry = await migrateDaemonWorktrees(
      { targetRoot, dryRun: true },
      { probeProcessesInside: async () => ({ ok: false, reason: 'lsof_failed:ENOENT' }) },
    );
    expect(probeFailDry.ok).toBe(true);
    expect(probeFailDry.blocked).toBe(true);
    expect(probeFailDry.blockers.some((b) => b.kind === 'process_probe_unavailable')).toBe(true);

    // 2. Pending GC journal blocks migration before mutating
    const gcJournal = join(sourceRoot, '.supervision-worktree-gc-journal.json');
    writeFileSync(gcJournal, '{"state":"planned"}', 'utf8');
    const gcJournalBlocked = await migrateDaemonWorktrees({ targetRoot });
    expect(gcJournalBlocked.ok).toBe(false);
    expect(gcJournalBlocked.blocked).toBe(true);
    expect(gcJournalBlocked.blockers.some((b) => b.kind === 'gc_journal_pending')).toBe(true);
    rmSync(gcJournal);

    // 3. Concurrent active migration lock blocks before mutating
    const migLock = join(stateDir, 'worktrees-migration.lock');
    writeFileSync(migLock, JSON.stringify({ runId: 'other', pid: process.pid, startedAt: Date.now() }), 'utf8');
    const lockBlocked = await migrateDaemonWorktrees({ targetRoot });
    expect(lockBlocked.ok).toBe(false);
    expect(lockBlocked.blocked).toBe(true);
    expect(lockBlocked.blockers.some((b) => b.kind === 'migration_lock')).toBe(true);
    expect(existsSync(sample.repoPath)).toBe(true);
    rmSync(migLock);
  });

  it('recovers interrupted migration when child exits immediately after git worktree move before DB or config write', async () => {
    const home = makeTempDir('imcodes-wt-crash-');
    const stateDir = join(home, 'state');
    const sourceRoot = join(stateDir, 'worktrees');
    const targetRoot = join(home, 'target-crash');
    mkdirSync(sourceRoot, { recursive: true });

    const sample = createSampleGitRepoWithWorktree(home, sourceRoot, { taskId: 'tsk_crash' });
    const db = new DatabaseSync(join(stateDir, 'task-pairs.sqlite'));
    db.exec(`
      CREATE TABLE IF NOT EXISTS task_pairs (
        project TEXT NOT NULL,
        task_id TEXT NOT NULL,
        state_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (project, task_id)
      );
    `);
    db.prepare('INSERT INTO task_pairs (project, task_id, state_json, updated_at) VALUES (?, ?, ?, ?)').run(
      sample.projectName,
      sample.taskId,
      JSON.stringify({
        taskId: sample.taskId,
        workspace: { kind: 'worktree', path: sample.repoPath, workingDir: sample.repoPath },
        material: { worktree: sample.repoPath },
      }),
      Date.now(),
    );
    db.close();

    // Run real child process that crashes (exit 89) after git worktree move succeeds inside verifyMovedWorktree.
    const crashScript = `
      import { migrateDaemonWorktrees } from ${JSON.stringify(resolve('src/daemon/worktrees-migration.ts'))};
      const res = await migrateDaemonWorktrees(
        { targetRoot: ${JSON.stringify(targetRoot)} },
        {
          verifyMovedWorktree: async () => {
            process.exit(89);
          },
        },
      );
      console.error('unexpected migrate return:', JSON.stringify(res));
    `;
    // Run dedicated node --import tsx subprocess directly so process.exit(89) runs migrateDaemonWorktrees cleanly.
    const childExit = await new Promise<{ code: number; stderr: string }>((done) => {
      const child = execFile(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', crashScript],
        {
          env: { ...process.env, HOME: home, IMCODES_HOME: stateDir, IMCODES_WORKTREES_ROOT: '' },
          timeout: 30_000,
        },
        (error, _stdout, stderr) => {
          const code = error && typeof error.code === 'number' ? error.code : (error ? 1 : 0);
          done({ code, stderr: String(stderr ?? '') });
        },
      );
      child.stdin?.end();
    });
    expect(childExit.code, childExit.stderr).toBe(89);

    const movedRepo = join(targetRoot, sample.projectName, sample.sessionName, sample.assignmentId, 'repo');
    const journalPath = join(stateDir, 'worktrees-migration-journal.json');
    expect(existsSync(sample.repoPath)).toBe(false);
    expect(existsSync(movedRepo)).toBe(true);
    expect(existsSync(journalPath)).toBe(true);
    expect(existsSync(join(stateDir, 'config.yaml'))).toBe(false);

    vi.stubEnv('HOME', home);
    vi.stubEnv('IMCODES_HOME', stateDir);
    vi.stubEnv('IMCODES_WORKTREES_ROOT', '');
    delete process.env['IMCODES_WORKTREES_ROOT'];

    // Mark the crashed child's file locks expired so retry can reclaim them (daemon.sock/daemon.lock.json are reclaimed via dead PID).
    for (const lockFile of [join(stateDir, 'worktrees-migration.lock'), join(sourceRoot, '.supervision-worktree-gc.lock')]) {
      const parsedLock = JSON.parse(readFileSync(lockFile, 'utf8')) as Record<string, unknown>;
      writeFileSync(lockFile, JSON.stringify({ ...parsedLock, startedAt: 0 }), 'utf8');
    }

    // Retry reclaims dead child's locks, completes metadata + SQLite + config.yaml cleanly.
    const { migrateDaemonWorktrees } = await import('../../src/daemon/worktrees-migration.js');
    const retryRes = await migrateDaemonWorktrees({ targetRoot });
    expect(retryRes.ok).toBe(true);
    expect(retryRes.discovered).toBe(1);
    expect(retryRes.migrated).toHaveLength(1);
    expect(retryRes.migrated[0]!.method).toBe('recovered');
    expect(retryRes.dbUpdatedPairs).toBe(1);
    expect(retryRes.configUpdated).toBe(true);
    expect(existsSync(journalPath)).toBe(false);
    expect(existsSync(sample.metadataPath)).toBe(false);

    const dbAfter = new DatabaseSync(join(stateDir, 'task-pairs.sqlite'));
    const row = dbAfter.prepare('SELECT state_json FROM task_pairs WHERE task_id = ?').get(sample.taskId) as { state_json: string };
    dbAfter.close();
    const parsed = JSON.parse(row.state_json) as { workspace: { path: string; workingDir: string }; material: { worktree: string } };
    expect(parsed.workspace.path).toBe(movedRepo);
    expect(parsed.workspace.workingDir).toBe(movedRepo);
    expect(parsed.material.worktree).toBe(movedRepo);
  });

  it('preserves dstRepo and untracked data when same-device rollback fails, and keeps pre-existing metadata files intact', async () => {
    const home = makeTempDir('imcodes-wt-revfail-');
    const stateDir = join(home, 'state');
    const sourceRoot = join(stateDir, 'worktrees');
    const targetRoot = join(home, 'target-revfail');
    mkdirSync(sourceRoot, { recursive: true });

    vi.stubEnv('HOME', home);
    vi.stubEnv('IMCODES_HOME', stateDir);
    vi.stubEnv('IMCODES_WORKTREES_ROOT', '');
    delete process.env['IMCODES_WORKTREES_ROOT'];

    const sample = createSampleGitRepoWithWorktree(home, sourceRoot, { taskId: 'tsk_revfail' });
    writeFileSync(join(sample.repoPath, 'untracked-notes.txt'), 'must not lose this\n', 'utf8');
    const { migrateDaemonWorktrees } = await import('../../src/daemon/worktrees-migration.js');

    // Inject obstacle at srcRepo right after git worktree move succeeds so reverse git move fails.
    const movedDst = join(targetRoot, sample.projectName, sample.sessionName, sample.assignmentId, 'repo');
    const failRes = await migrateDaemonWorktrees(
      { targetRoot, updateConfig: false },
      {
        verifyMovedWorktree: async () => {
          mkdirSync(sample.repoPath, { recursive: true });
          writeFileSync(join(sample.repoPath, 'blocker.txt'), 'occupied\n', 'utf8');
          throw new Error('injected_same_device_verify_failure');
        },
      },
    );
    expect(failRes.ok).toBe(false);
    expect(failRes.failed).toHaveLength(1);
    expect(failRes.failed[0]!.error).toContain(movedDst);
    expect(existsSync(movedDst)).toBe(true);
    expect(readFileSync(join(movedDst, 'untracked-notes.txt'), 'utf8')).toBe('must not lose this\n');
    expect(runGit(sample.mainRepo, ['worktree', 'list', '--porcelain'])).toContain(realpathSync(movedDst));
    expect(existsSync(join(stateDir, 'worktrees-migration-journal.json'))).toBe(true);

    // Clean up failed run obstacle to test pre-existing dstMetadata collision does not delete foreign metadata.json.
    rmSync(join(stateDir, 'worktrees-migration-journal.json'));
    const sample2 = createSampleGitRepoWithWorktree(home, sourceRoot, { projectName: 'myproj2', taskId: 'tsk_metaexist' });
    const foreignDstMeta = join(targetRoot, sample2.projectName, sample2.sessionName, sample2.assignmentId, 'metadata.json');
    const metaFailRes = await migrateDaemonWorktrees(
      { sourceRoot, targetRoot, updateConfig: false },
      {
        verifyMovedWorktree: async () => {
          mkdirSync(join(targetRoot, sample2.projectName, sample2.sessionName, sample2.assignmentId), { recursive: true });
          writeFileSync(foreignDstMeta, '{"foreign":true}', 'utf8');
        },
      },
    );
    expect(metaFailRes.ok).toBe(false);
    expect(readFileSync(foreignDstMeta, 'utf8')).toBe('{"foreign":true}');
  });

  it('mutually excludes concurrent daemon startup via acquireInstanceLock and fails closed on truncated/timed-out/uninspectable process probes', async () => {
    const home = makeTempDir('imcodes-wt-race-');
    const stateDir = join(home, 'state');
    const sourceRoot = join(stateDir, 'worktrees');
    const targetRoot = join(home, 'target-race');
    mkdirSync(sourceRoot, { recursive: true });

    vi.stubEnv('HOME', home);
    vi.stubEnv('IMCODES_HOME', stateDir);
    vi.stubEnv('IMCODES_WORKTREES_ROOT', '');
    delete process.env['IMCODES_WORKTREES_ROOT'];

    const sample = createSampleGitRepoWithWorktree(home, sourceRoot, { taskId: 'tsk_race' });
    const { migrateDaemonWorktrees, probeProcessesInsidePaths } = await import('../../src/daemon/worktrees-migration.js');
    const { acquireInstanceLock, DaemonInstanceLockError, releaseInstanceLock } = await import('../../src/daemon/instance-lock.js');

    // 1. Synchronization-point race: migration pauses inside locks while daemon startup tries acquireInstanceLock().
    let notifyLockHeld!: () => void;
    let releaseMigration!: () => void;
    const lockHeldPromise = new Promise<void>((resolve) => { notifyLockHeld = resolve; });
    const waitReleasePromise = new Promise<void>((resolve) => { releaseMigration = resolve; });

    const migPromise = migrateDaemonWorktrees(
      { targetRoot, dryRun: false },
      {
        probeProcessesInside: async () => {
          notifyLockHeld();
          await waitReleasePromise;
          return { ok: true, matches: [] };
        },
      },
    );

    await lockHeldPromise;
    await expect(acquireInstanceLock({
      socketPath: join(stateDir, 'daemon.sock'),
      metadataPath: join(stateDir, 'daemon.lock.json'),
      pidPath: join(stateDir, 'daemon.pid'),
    })).rejects.toMatchObject({ code: 'DAEMON_ALREADY_RUNNING' } satisfies Partial<InstanceType<typeof DaemonInstanceLockError>>);

    releaseMigration();
    const migDone = await migPromise;
    expect(migDone.ok).toBe(true);

    // Reverse: active daemon instance lock blocks migration before reading/migrating.
    const sampleBack = join(home, 'target-race-2');
    const daemonLock = await acquireInstanceLock({
      socketPath: join(stateDir, 'daemon.sock'),
      metadataPath: join(stateDir, 'daemon.lock.json'),
      pidPath: join(stateDir, 'daemon.pid'),
    });
    try {
      const migBlockedByDaemon = await migrateDaemonWorktrees({ targetRoot: sampleBack });
      expect(migBlockedByDaemon.ok).toBe(false);
      expect(migBlockedByDaemon.blocked).toBe(true);
      expect(migBlockedByDaemon.blockers.some((b) => b.kind === 'daemon_running')).toBe(true);
    } finally {
      await releaseInstanceLock(daemonLock);
    }

    // 2. Real subprocess process probes returning partial stdout on timeout and maxBuffer must fail closed.
    if (process.platform !== 'win32') {
      const timeoutHelper = join(home, 'fake-lsof-timeout.sh');
      writeFileSync(timeoutHelper, '#!/bin/sh\nprintf "p99991\\nn/tmp/safe\\n"\nsleep 5\n', { mode: 0o755 });
      const timeoutRes = await probeProcessesInsidePaths([sample.repoPath], {
        lsofCommand: timeoutHelper,
        lsofTimeoutMs: 120,
      });
      expect(timeoutRes.ok).toBe(false);
      if (!timeoutRes.ok) expect(timeoutRes.reason).toContain('lsof_failed');

      const maxBufHelper = join(home, 'fake-lsof-maxbuf.sh');
      writeFileSync(maxBufHelper, '#!/bin/sh\nprintf "p99992\\nn/tmp/safe\\n"\nprintf "%0200d\\n" 1\n', { mode: 0o755 });
      const maxBufRes = await probeProcessesInsidePaths([sample.repoPath], {
        lsofCommand: maxBufHelper,
        lsofMaxBuffer: 64,
      });
      expect(maxBufRes.ok).toBe(false);
      if (!maxBufRes.ok) expect(maxBufRes.reason).toContain('lsof_failed');

      // Linux /proc probe: live unreadable fd/ fails closed while exited missing PID is ignored.
      const syntheticPid = (offset: number, selfPid = process.pid): number => selfPid + 100 + offset;
      const fakeProc = join(home, 'fake-proc');
      const livePidNum = syntheticPid(1);
      const exitedPidNum = syntheticPid(2);
      const livePidDir = join(fakeProc, String(livePidNum));
      const liveFdDir = join(livePidDir, 'fd');
      mkdirSync(liveFdDir, { recursive: true });
      symlinkSync('/tmp/safe-cwd', join(livePidDir, 'cwd'));
      writeFileSync(join(livePidDir, 'stat'), `${livePidNum} (node) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0\n`);
      // Reaped/zombie pid with vanished cwd/fd must be ignored cleanly rather than failing closed.
      const exitedDir = join(fakeProc, String(exitedPidNum));
      mkdirSync(exitedDir, { recursive: true });
      writeFileSync(join(exitedDir, 'stat'), `${exitedPidNum} (node) Z 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0\n`);

      chmodSync(liveFdDir, 0o000);
      try {
        const procBlocked = await probeProcessesInsidePaths([sample.repoPath], { procRoot: fakeProc });
        // Note: as root (uid=0 in some CI containers) chmod 0o000 is bypassed; check non-root real permission failure.
        if (typeof process.getuid === 'function' && process.getuid() !== 0) {
          expect(procBlocked.ok).toBe(false);
          if (!procBlocked.ok) expect(procBlocked.reason).toContain('proc_fd_uninspectable');
        }
      } finally {
        chmodSync(liveFdDir, 0o755);
      }

      // Restore readable fd and verify live open fd match works + missing fd ignores cleanly.
      symlinkSync(sample.mainRepo, join(liveFdDir, '3'));
      const matched = await probeProcessesInsidePaths([sample.mainRepo], { procRoot: fakeProc });
      expect(matched.ok).toBe(true);
      if (matched.ok) expect(matched.matches.some((m) => m.pid === livePidNum)).toBe(true);

      // Genuine chmod 0o000 on fakeProc/fd MUST still fail closed even when status carries non-zero CapPrm/CapEff.
      const capStatusPath = join(livePidDir, 'status');
      writeFileSync(
        capStatusPath,
        'Name:\tsystemd\nUid:\t1000\t1000\t1000\t1000\nCapPrm:\t0000000800000000\nCapEff:\t0000000800000000\n',
      );
      chmodSync(liveFdDir, 0o000);
      try {
        if (typeof process.getuid === 'function' && process.getuid() !== 0) {
          const capBlockedDac = await probeProcessesInsidePaths([sample.repoPath], { procRoot: fakeProc });
          expect(capBlockedDac.ok).toBe(false);
          if (!capBlockedDac.ok) expect(capBlockedDac.reason).toContain('proc_fd_uninspectable');
        }
      } finally {
        chmodSync(liveFdDir, 0o755);
      }

      // Layer 1 + Layer 2 with procfs DAC bits (0o555/0o777/0o500/0o300) + injected EACCES:
      // 1) Verified exempted OS service/agent processes (systemd --user, setgid ssh-agent, root-parented sshd)
      //    bypass kernel ptrace_may_access EACCES while STILL matching any readable cwd/fd on the same PID.
      type ProcFs = NonNullable<import('../../src/daemon/worktrees-migration.js').ProcessProbeDeps['procFs']>;
      const eaccesErr = () => Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      const osServiceRes = await probeProcessesInsidePaths([sample.repoPath], {
        procRoot: '/fake-os-proc',
        currentUid: 1000,
        procFs: {
          readdir: (async (target: string) => {
            if (target === '/fake-os-proc') return ['2342', '769515', '769516'];
            if (target === '/fake-os-proc/2342/fd') return ['3', '9'];
            if (target === '/fake-os-proc/769515/fd') throw eaccesErr();
            if (target === '/fake-os-proc/769516/fd') return ['1'];
            return [];
          }) as ProcFs['readdir'],
          readlink: (async (target: string) => {
            if (target === '/fake-os-proc/2342/fd/3') return join(sample.repoPath, 'held.lock');
            if (target === '/fake-os-proc/769516/cwd') return '/tmp/safe-cwd';
            throw eaccesErr();
          }) as ProcFs['readlink'],
          readFile: (async (target: string) => {
            if (target.startsWith('/fake-os-proc/2342/')) {
              if (target.endsWith('/comm')) return 'systemd\n';
              if (target.endsWith('/cmdline')) return '/usr/lib/systemd/systemd\0--user\0';
              if (target.endsWith('/cgroup')) return '0::/user.slice/user-1000.slice/user@1000.service/init.scope\n';
              if (target.endsWith('/status')) return 'Name:\tsystemd\nCapPrm:\t0000000800000000\nCapEff:\t0000000800000000\n';
              return '2342 (systemd) S 1 2342 2342 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0\n';
            }
            if (target.startsWith('/fake-os-proc/769515/')) {
              if (target.endsWith('/comm')) return 'ssh-agent\n';
              if (target.endsWith('/cmdline')) return '/usr/bin/ssh-agent\0-s\0';
              if (target.endsWith('/cgroup')) return '0::/system.slice/imcodes-desktop-session.service\n';
              if (target.endsWith('/status')) return 'Name:\tssh-agent\nGid:\t1000\t1000\t103\t1000\nCapPrm:\t0000000000000000\n';
              return '769515 (ssh-agent) S 1 769515 769515 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0\n';
            }
            if (target.endsWith('/comm')) return 'sshd\n';
            if (target.endsWith('/cmdline')) return 'sshd: k@pts/33\0';
            if (target.endsWith('/cgroup')) return '0::/user.slice/user-1000.slice/session-33.scope\n';
            if (target.endsWith('/status')) return 'Name:\tsshd\nGid:\t1000\t1000\t1000\t1000\nCapPrm:\t0000000000000000\n';
            return '769516 (sshd) S 2448908 2448908 2448908 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0\n';
          }) as ProcFs['readFile'],
          lstat: (async (target: string) => {
            if (target === '/fake-os-proc/2448908') {
              return { uid: 0, mode: 0o040555, isDirectory: () => true, isSymbolicLink: () => false };
            }
            if (/^\/fake-os-proc\/\d+$/.test(target)) {
              return { uid: 1000, mode: 0o040555, isDirectory: () => true, isSymbolicLink: () => false };
            }
            if (target.endsWith('/cwd')) {
              return { uid: target.includes('/2342/') ? 1000 : 0, mode: 0o120777, isDirectory: () => false, isSymbolicLink: () => true };
            }
            if (target.endsWith('/fd')) {
              return { uid: 0, mode: 0o040500, isDirectory: () => true, isSymbolicLink: () => false };
            }
            if (target === '/fake-os-proc/2342/fd/9') {
              // systemd --user O_PATH fd exposes mode 0o120000 symlink.
              return { uid: 1000, mode: 0o120000, isDirectory: () => false, isSymbolicLink: () => true };
            }
            if (target === '/fake-os-proc/769516/fd/1') {
              return { uid: 0, mode: 0o120300, isDirectory: () => false, isSymbolicLink: () => true };
            }
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          }) as unknown as ProcFs['lstat'],
        },
      });
      expect(osServiceRes.ok).toBe(true);
      if (osServiceRes.ok) {
        // PID 2342 skipped EACCES on cwd, yet still scanned fd/3 and caught the open handle inside sample.repoPath.
        expect(osServiceRes.matches).toEqual([
          { pid: 2342, cwd: join(sample.repoPath, 'held.lock'), target: resolve(sample.repoPath) },
        ]);
      }

      // 2) Ordinary non-exempt worker process with task_dump_owner EACCES MUST still fail closed.
      const nonDumpPid = syntheticPid(20);
      const nonDumpPidStr = String(nonDumpPid);
      const ordinaryNonDumpableRes = await probeProcessesInsidePaths([sample.repoPath], {
        procRoot: '/fake-worker-proc',
        currentUid: 1000,
        procFs: {
          readdir: (async () => [nonDumpPidStr]) as ProcFs['readdir'],
          readlink: (async () => {
            throw eaccesErr();
          }) as ProcFs['readlink'],
          readFile: (async (target: string) => {
            if (target.endsWith('/comm')) return 'node\n';
            if (target.endsWith('/cmdline')) return '/usr/bin/node\0worker.js\0';
            if (target.endsWith('/cgroup')) return '0::/user.slice/user-1000.slice/session-1.scope\n';
            if (target.endsWith('/status')) return 'Name:\tnode\nGid:\t1000\t1000\t1000\t1000\nCapPrm:\t0000000000000000\n';
            return `${nonDumpPidStr} (node) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0\n`;
          }) as ProcFs['readFile'],
          lstat: (async (target: string) => {
            if (target === `/fake-worker-proc/${nonDumpPidStr}`) {
              return { uid: 1000, mode: 0o040555, isDirectory: () => true, isSymbolicLink: () => false };
            }
            return { uid: 0, mode: 0o120777, isDirectory: () => false, isSymbolicLink: () => true };
          }) as unknown as ProcFs['lstat'],
        },
      });
      expect(ordinaryNonDumpableRes).toEqual({ ok: false, reason: `proc_cwd_uninspectable:${nonDumpPidStr}:EACCES` });

      // 2b) Exit-race regression: initial cwd EACCES -> valid lstat -> stat becomes Z (zombie) or PID vanishes (ENOENT)
      //     during identity inspection MUST ignore the exited/reclaimed PID instead of reporting proc_cwd_uninspectable.
      const enoentErr = () => Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
      const zombiePidStr = String(syntheticPid(30));
      const vanishedPidStr = String(syntheticPid(31));
      const zombieAfterEaccesRes = await probeProcessesInsidePaths([sample.repoPath], {
        procRoot: '/fake-zombie-race-proc',
        currentUid: 1000,
        procFs: {
          readdir: (async (target: string) => {
            if (target === '/fake-zombie-race-proc') return [zombiePidStr, vanishedPidStr];
            return [];
          }) as ProcFs['readdir'],
          readlink: (async () => {
            throw eaccesErr();
          }) as ProcFs['readlink'],
          readFile: (async (target: string) => {
            if (target.startsWith(`/fake-zombie-race-proc/${zombiePidStr}/`)) {
              if (target.endsWith('/stat')) return `${zombiePidStr} (git) Z 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0\n`;
              throw enoentErr();
            }
            if (target.startsWith(`/fake-zombie-race-proc/${vanishedPidStr}/`)) {
              if (target.endsWith('/comm')) return '';
              throw enoentErr();
            }
            throw enoentErr();
          }) as ProcFs['readFile'],
          lstat: (async (target: string) => {
            if (/^\/fake-zombie-race-proc\/\d+$/.test(target)) {
              return { uid: 1000, mode: 0o040555, isDirectory: () => true, isSymbolicLink: () => false };
            }
            if (target.endsWith('/cwd')) {
              return { uid: 0, mode: 0o120777, isDirectory: () => false, isSymbolicLink: () => true };
            }
            throw enoentErr();
          }) as unknown as ProcFs['lstat'],
        },
      });
      expect(zombieAfterEaccesRes).toEqual({ ok: true, matches: [] });

      // 2c) Mid-teardown do_exit() race: initial stat is still 'R'/'S' while cwd/fd returns ENOENT/ESRCH or EACCES,
      //     and transitions to 'Z'/ENOENT (or recovers readable target on execve) on the bounded re-check.
      //     Use synthetic PIDs offset strictly above process.pid so self-PID filtering never skips a test case.
      const esrchErr = () => Object.assign(new Error('ESRCH: no such process'), { code: 'ESRCH' });
      const liveStatLine = (pid: string, state = 'S') =>
        `${pid} (worker) ${state} 1 1 1 0 -1 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0\n`;
      const zombieStatLine = (pid: string) =>
        `${pid} (worker) Z 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0\n`;

      const raceCwdPidStr = String(syntheticPid(41));
      const raceFdPidStr = String(syntheticPid(42));
      const raceEaccesPidStr = String(syntheticPid(43));
      const raceRecoverPid = syntheticPid(44);
      const raceRecoverPidStr = String(raceRecoverPid);
      const persistentPid = syntheticPid(49);
      const persistentPidStr = String(persistentPid);
      expect(syntheticPid(44, 8404)).not.toBe(8404);
      expect(syntheticPid(49, 8499)).not.toBe(8499);

      const statReadsByPid = new Map<string, number>();
      const teardownRaceRes = await probeProcessesInsidePaths([sample.repoPath], {
        procRoot: '/fake-teardown-race-proc',
        currentUid: 1000,
        procTransitionDelayMs: 0,
        procFs: {
          readdir: (async (target: string) => {
            if (target === '/fake-teardown-race-proc') {
              return [raceCwdPidStr, raceFdPidStr, raceEaccesPidStr, raceRecoverPidStr];
            }
            if (target === `/fake-teardown-race-proc/${raceCwdPidStr}/fd`) return [];
            if (target === `/fake-teardown-race-proc/${raceFdPidStr}/fd`) throw esrchErr();
            if (target === `/fake-teardown-race-proc/${raceRecoverPidStr}/fd`) return [];
            return [];
          }) as ProcFs['readdir'],
          readlink: (async (target: string) => {
            if (target === `/fake-teardown-race-proc/${raceCwdPidStr}/cwd`) throw enoentErr();
            if (target === `/fake-teardown-race-proc/${raceFdPidStr}/cwd`) return '/tmp/safe-cwd';
            if (target === `/fake-teardown-race-proc/${raceEaccesPidStr}/cwd`) throw eaccesErr();
            if (target === `/fake-teardown-race-proc/${raceRecoverPidStr}/cwd`) {
              const key = `${raceRecoverPidStr}-cwd`;
              const prev = statReadsByPid.get(key) ?? 0;
              statReadsByPid.set(key, prev + 1);
              if (prev === 0) throw enoentErr();
              return join(sample.repoPath, 'sub');
            }
            throw enoentErr();
          }) as ProcFs['readlink'],
          readFile: (async (target: string) => {
            const match = /^\/fake-teardown-race-proc\/(\d+)\/(stat|comm|cmdline|cgroup|status)$/.exec(target);
            const pid = match?.[1] ?? '';
            const file = match?.[2] ?? '';
            if (file === 'comm') return 'node\n';
            if (file === 'cmdline') return '/usr/bin/node\0worker.js\0';
            if (file === 'cgroup') return '0::/user.slice/user-1000.slice/session-1.scope\n';
            if (file === 'status') return 'Name:\tnode\nGid:\t1000\t1000\t1000\t1000\nCapPrm:\t0000000000000000\n';
            const count = (statReadsByPid.get(pid) ?? 0) + 1;
            statReadsByPid.set(pid, count);
            if (pid === raceCwdPidStr) return count === 1 ? liveStatLine(pid, 'R') : zombieStatLine(pid);
            if (pid === raceFdPidStr) {
              if (count === 1) return liveStatLine(pid, 'S');
              throw enoentErr();
            }
            if (pid === raceEaccesPidStr) return count <= 2 ? liveStatLine(pid, 'S') : zombieStatLine(pid);
            if (pid === raceRecoverPidStr) return liveStatLine(pid, 'S');
            throw enoentErr();
          }) as ProcFs['readFile'],
          lstat: (async (target: string) => {
            if (/^\/fake-teardown-race-proc\/\d+$/.test(target)) {
              return { uid: 1000, mode: 0o040555, isDirectory: () => true, isSymbolicLink: () => false };
            }
            if (target === `/fake-teardown-race-proc/${raceEaccesPidStr}/cwd`) {
              return { uid: 0, mode: 0o120777, isDirectory: () => false, isSymbolicLink: () => true };
            }
            throw enoentErr();
          }) as unknown as ProcFs['lstat'],
        },
      });
      expect(teardownRaceRes).toEqual({
        ok: true,
        matches: [
          { pid: raceRecoverPid, cwd: join(sample.repoPath, 'sub'), target: resolve(sample.repoPath) },
        ],
      });

      // Boundary: if a process remains alive ('S') with ENOENT on cwd across the re-check, probe MUST fail closed.
      const persistentEnoentRes = await probeProcessesInsidePaths([sample.repoPath], {
        procRoot: '/fake-persistent-enoent-proc',
        currentUid: 1000,
        procTransitionDelayMs: 0,
        procFs: {
          readdir: (async () => [persistentPidStr]) as ProcFs['readdir'],
          readlink: (async () => {
            throw enoentErr();
          }) as ProcFs['readlink'],
          readFile: (async () => liveStatLine(persistentPidStr, 'S')) as ProcFs['readFile'],
          lstat: (async () => ({
            uid: 1000,
            mode: 0o040555,
            isDirectory: () => true,
            isSymbolicLink: () => false,
          })) as unknown as ProcFs['lstat'],
        },
      });
      expect(persistentEnoentRes).toEqual({
        ok: false,
        reason: `proc_cwd_unavailable:${persistentPidStr}:ENOENT`,
      });

      // 3) Real Linux child process sitting in an isolated target toggles PR_SET_DUMPABLE=0:
      //    must match before dropping dumpable and MUST fail closed (not return ok:true) after.
      if (process.platform === 'linux' && typeof process.getuid === 'function' && process.getuid() !== 0) {
        const isolatedTarget = makeTempDir('imcodes-nondump-target-');
        const helperScript = [
          'import ctypes, sys, time',
          'print("ready", flush=True)',
          'sys.stdin.readline()',
          'rc = ctypes.CDLL(None).prctl(4, 0)',
          'print(f"dropped:{rc}", flush=True)',
          'time.sleep(30)',
        ].join('; ');
        let child: ReturnType<typeof spawn> | undefined;
        let canTestPrctl = false;
        try {
          execFileSync('python3', ['-c', 'import ctypes; assert ctypes.CDLL(None).prctl(4, 0) == 0'], { timeout: 5_000 });
          canTestPrctl = true;
        } catch {
          canTestPrctl = false;
        }
        if (canTestPrctl) {
          child = spawn('python3', ['-c', helperScript], {
            cwd: isolatedTarget,
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          spawnChildren.push(child);
          try {
            const waitForLine = (expected: string) => new Promise<void>((resolveWait, rejectWait) => {
              let buf = '';
              const timer = setTimeout(() => rejectWait(new Error(`Timed out waiting for ${expected}; got ${buf}`)), 5_000);
              const onData = (chunk: Buffer) => {
                buf += chunk.toString('utf8');
                if (buf.includes(expected)) {
                  clearTimeout(timer);
                  child?.stdout?.off('data', onData);
                  resolveWait();
                }
              };
              child?.stdout?.on('data', onData);
              child?.once('exit', (code) => {
                clearTimeout(timer);
                rejectWait(new Error(`Child exited (${code}) before ${expected}; output=${buf}`));
              });
            });

            await waitForLine('ready');
            const beforeDrop = await probeProcessesInsidePaths([isolatedTarget]);
            expect(beforeDrop.ok).toBe(true);
            if (beforeDrop.ok) {
              expect(beforeDrop.matches.some((m) => m.pid === child?.pid)).toBe(true);
            }

            child.stdin?.write('drop\n');
            await waitForLine('dropped:0');

            const afterDrop = await probeProcessesInsidePaths([isolatedTarget]);
            expect(afterDrop).toEqual({
              ok: false,
              reason: `proc_cwd_uninspectable:${child.pid}:EACCES`,
            });
          } finally {
            await killAndWaitChildExit(child);
          }
        }
      }
    }
  });

  it('atomically publishes metadata and refuses 0-byte or mismatched destination metadata without deleting source metadata', async () => {
    const home = makeTempDir('imcodes-wt-meta-');
    const stateDir = join(home, 'state');
    const sourceRoot = join(stateDir, 'worktrees');
    const targetRoot = join(home, 'target-meta');
    mkdirSync(sourceRoot, { recursive: true });

    const sample = createSampleGitRepoWithWorktree(home, sourceRoot, { taskId: 'tsk_metacrash' });

    // 1. Subprocess exits 89 right before atomic metadata publish: dstMetadataPath never becomes 0-byte, retry completes cleanly.
    const crashMetaScript = `
      import { migrateDaemonWorktrees } from ${JSON.stringify(resolve('src/daemon/worktrees-migration.ts'))};
      const res = await migrateDaemonWorktrees(
        { targetRoot: ${JSON.stringify(targetRoot)} },
        {
          beforeMetadataPublish: async () => {
            process.exit(89);
          },
        },
      );
      console.error('unexpected migrate return:', JSON.stringify(res));
    `;
    await runCrashMigrationScript(crashMetaScript, { home, stateDir });

    const movedAsgDir = join(targetRoot, sample.projectName, sample.sessionName, sample.assignmentId);
    const movedRepo = join(movedAsgDir, 'repo');
    const dstMeta = join(movedAsgDir, 'metadata.json');
    expect(existsSync(movedRepo)).toBe(true);
    expect(existsSync(dstMeta)).toBe(false);
    expect(existsSync(sample.metadataPath)).toBe(true);

    // Expire crashed child's file locks, then place a 0-byte dstMeta and verify retry REFUSES and keeps srcMetadataPath + journal.
    for (const lockFile of [join(stateDir, 'worktrees-migration.lock'), join(sourceRoot, '.supervision-worktree-gc.lock')]) {
      const parsedLock = JSON.parse(readFileSync(lockFile, 'utf8')) as Record<string, unknown>;
      writeFileSync(lockFile, JSON.stringify({ ...parsedLock, startedAt: 0 }), 'utf8');
    }
    writeFileSync(dstMeta, '', 'utf8');

    vi.stubEnv('HOME', home);
    vi.stubEnv('IMCODES_HOME', stateDir);
    vi.stubEnv('IMCODES_WORKTREES_ROOT', '');
    delete process.env['IMCODES_WORKTREES_ROOT'];

    const { migrateDaemonWorktrees } = await import('../../src/daemon/worktrees-migration.js');
    const emptyMetaRes = await migrateDaemonWorktrees({ targetRoot });
    expect(emptyMetaRes.ok).toBe(false);
    expect(emptyMetaRes.failed).toHaveLength(1);
    expect(emptyMetaRes.failed[0]!.error).toContain('Destination metadata conflict');
    expect(emptyMetaRes.configUpdated).toBe(false);
    expect(existsSync(sample.metadataPath)).toBe(true);
    expect(existsSync(join(stateDir, 'worktrees-migration-journal.json'))).toBe(true);

    // Mismatched taskId metadata at destination must also fail closed without deleting source metadata.
    writeFileSync(dstMeta, JSON.stringify({ taskId: 'tsk_wrong', repoPath: movedRepo }), 'utf8');
    const mismatchMetaRes = await migrateDaemonWorktrees({ targetRoot });
    expect(mismatchMetaRes.ok).toBe(false);
    expect(mismatchMetaRes.failed[0]!.error).toContain('mismatched_taskId');
    expect(existsSync(sample.metadataPath)).toBe(true);

    // Removing the corrupt/foreign obstacle allows idempotent retry to publish full metadata and finish cleanly.
    rmSync(dstMeta);
    const recoveredRes = await migrateDaemonWorktrees({ targetRoot });
    expect(recoveredRes.ok).toBe(true);
    expect(recoveredRes.configUpdated).toBe(true);
    expect(existsSync(sample.metadataPath)).toBe(false);
    const finalMeta = JSON.parse(readFileSync(dstMeta, 'utf8')) as { taskId: string; repoPath: string };
    expect(finalMeta.taskId).toBe(sample.taskId);
    expect(finalMeta.repoPath).toBe(movedRepo);
  });

  it('preserves external destination directory sentinel on conflict during apply, cross-device copy, and journal retry', async () => {
    const home = makeTempDir('imcodes-wt-extdst-');
    const stateDir = join(home, 'state');
    const sourceRoot = join(stateDir, 'worktrees');
    const targetRoot = join(home, 'target-extdst');
    mkdirSync(sourceRoot, { recursive: true });

    vi.stubEnv('HOME', home);
    vi.stubEnv('IMCODES_HOME', stateDir);
    vi.stubEnv('IMCODES_WORKTREES_ROOT', '');
    delete process.env['IMCODES_WORKTREES_ROOT'];

    const sample = createSampleGitRepoWithWorktree(home, sourceRoot, { taskId: 'tsk_ext' });
    const dstAsgDir = join(targetRoot, sample.projectName, sample.sessionName, sample.assignmentId);
    const externalDst = join(dstAsgDir, 'repo');
    const sentinel = join(externalDst, 'external-sentinel.txt');
    const { migrateDaemonWorktrees } = await import('../../src/daemon/worktrees-migration.js');

    // 1. Same-device race after in_progress journal write: external dstRepo created before git move.
    const sameDevConflict = await migrateDaemonWorktrees(
      { targetRoot, updateConfig: false },
      {
        beforeRepoMove: async () => {
          mkdirSync(externalDst, { recursive: true });
          writeFileSync(sentinel, 'do-not-delete\n', 'utf8');
        },
      },
    );
    expect(sameDevConflict.ok).toBe(false);
    expect(sameDevConflict.failed).toHaveLength(1);
    expect(existsSync(sample.repoPath)).toBe(true);
    expect(readFileSync(sentinel, 'utf8')).toBe('do-not-delete\n');

    // 2. Cross-device copy_repair race with external dstRepo: copies to staging, fails at exclusive dstRepo mkdir, preserves sentinel.
    rmSync(externalDst, { recursive: true, force: true });
    const copyConflict = await migrateDaemonWorktrees(
      { targetRoot, updateConfig: false },
      {
        forceCrossDeviceFallback: true,
        beforeRepoMove: async () => {
          mkdirSync(externalDst, { recursive: true });
          writeFileSync(sentinel, 'do-not-delete-copy\n', 'utf8');
        },
      },
    );
    expect(copyConflict.ok).toBe(false);
    expect(copyConflict.failed).toHaveLength(1);
    expect(existsSync(sample.repoPath)).toBe(true);
    expect(readFileSync(sentinel, 'utf8')).toBe('do-not-delete-copy\n');

    // 3. Pending in_progress journal retry when both srcRepo and external dstRepo exist preserves external sentinel.
    const fakeStagingDst = `${externalDst}.staging-${sample.taskId}`;
    mkdirSync(fakeStagingDst, { recursive: true });
    writeFileSync(join(fakeStagingDst, 'partial.txt'), 'temp\n', 'utf8');
    writeFileSync(
      join(stateDir, 'worktrees-migration-journal.json'),
      JSON.stringify({
        version: 1,
        sourceRoot,
        targetRoot,
        records: [{
          status: 'in_progress',
          srcRepo: sample.repoPath,
          dstRepo: externalDst,
          isLinkedWorktree: true,
          hadGit: true,
          stagingDst: fakeStagingDst,
          srcMetadataPath: sample.metadataPath,
          dstMetadataPath: join(dstAsgDir, 'metadata.json'),
          metadataUpdated: false,
          method: 'git_worktree_move',
        }],
        updatedAt: Date.now(),
      }),
      'utf8',
    );
    const retryConflict = await migrateDaemonWorktrees({ targetRoot, updateConfig: false });
    expect(retryConflict.ok).toBe(false);
    expect(retryConflict.failed[0]!.error).toContain('Destination conflict');
    expect(existsSync(fakeStagingDst)).toBe(false);
    expect(existsSync(sample.repoPath)).toBe(true);
    expect(readFileSync(sentinel, 'utf8')).toBe('do-not-delete-copy\n');
  });

  it('protects active migration holder from daemon.pid targeting and macOS launchctl restart/signal paths', async () => {
    const home = makeTempDir('imcodes-wt-norestart-');
    const stateDir = join(home, 'state');
    const sourceRoot = join(stateDir, 'worktrees');
    const targetRoot = join(home, 'target-norestart');
    mkdirSync(sourceRoot, { recursive: true });

    vi.stubEnv('HOME', home);
    vi.stubEnv('IMCODES_HOME', stateDir);
    vi.stubEnv('IMCODES_WORKTREES_ROOT', '');
    delete process.env['IMCODES_WORKTREES_ROOT'];

    createSampleGitRepoWithWorktree(home, sourceRoot, { taskId: 'tsk_norestart' });
    const { migrateDaemonWorktrees } = await import('../../src/daemon/worktrees-migration.js');
    const { killStaleImcodesProcesses, restartMacosLaunchdService } = await import('../../src/cli.js');

    let notifyLocked!: () => void;
    let releaseMig!: () => void;
    const lockedReady = new Promise<void>((resolve) => { notifyLocked = resolve; });
    const waitRelease = new Promise<void>((resolve) => { releaseMig = resolve; });

    const migPromise = migrateDaemonWorktrees(
      { targetRoot },
      {
        probeProcessesInside: async () => {
          notifyLocked();
          await waitRelease;
          return { ok: true, matches: [] };
        },
      },
    );

    await lockedReady;
    // Migration must hold daemon.lock.json with ownerKind=worktrees-migration and must NOT write daemon.pid.
    expect(existsSync(join(stateDir, 'daemon.pid'))).toBe(false);
    const lockJson = JSON.parse(readFileSync(join(stateDir, 'daemon.lock.json'), 'utf8')) as {
      pid: number;
      startToken: string;
      ownerKind?: string;
    };
    expect(lockJson.ownerKind).toBe('worktrees-migration');

    const launchctlCalls: string[] = [];
    const killCalls: Array<{ pid: number; signal: string | number }> = [];
    const plistPath = join(home, 'com.imcodes.daemon.plist');
    writeFileSync(plistPath, '<plist/>', 'utf8');

    // Simulated macOS launchctl restart must block before unloading/reloading or signalling migration.
    expect(() => restartMacosLaunchdService({
      plistPath,
      homeDir: stateDir,
      runCommand: (cmd) => { launchctlCalls.push(cmd); },
      staleDeps: {
        homeDir: stateDir,
        killProcess: (pid, sig) => { killCalls.push({ pid, signal: sig }); },
      },
    })).toThrow(/Worktrees migration/i);
    expect(launchctlCalls).toEqual([]);
    expect(killCalls).toEqual([]);

    // Even if a synthetic daemon.pid points at another PID while ownerKind=worktrees-migration is active, killStaleImcodesProcesses never signals.
    writeFileSync(join(stateDir, 'daemon.pid'), String(lockJson.pid), 'utf8');
    expect(() => killStaleImcodesProcesses({
      homeDir: stateDir,
      killProcess: (pid, sig) => { killCalls.push({ pid, signal: sig }); },
    })).toThrow(/Worktrees migration/i);
    expect(killCalls).toEqual([]);

    releaseMig();
    const res = await migPromise;
    expect(res.ok).toBe(true);
  });

  it('recovers cross-device staged publish across mkdir-placeholder and post-rename interrupts, and fails closed when moved target is offline', async () => {
    const home = makeTempDir('imcodes-wt-xdevrec-');
    const stateDir = join(home, 'state');
    const sourceRoot = join(stateDir, 'worktrees');
    const targetRoot = join(home, 'target-xdevrec');
    mkdirSync(sourceRoot, { recursive: true });

    vi.stubEnv('HOME', home);
    vi.stubEnv('IMCODES_HOME', stateDir);
    vi.stubEnv('IMCODES_WORKTREES_ROOT', '');
    delete process.env['IMCODES_WORKTREES_ROOT'];

    const createPairedDb = (sample: ReturnType<typeof createSampleGitRepoWithWorktree>) => {
      const db = new DatabaseSync(join(stateDir, 'task-pairs.sqlite'));
      db.exec(`
        CREATE TABLE IF NOT EXISTS task_pairs (
          project TEXT NOT NULL,
          task_id TEXT NOT NULL,
          state_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (project, task_id)
        );
      `);
      db.prepare('INSERT OR REPLACE INTO task_pairs (project, task_id, state_json, updated_at) VALUES (?, ?, ?, ?)').run(
        sample.projectName,
        sample.taskId,
        JSON.stringify({
          taskId: sample.taskId,
          workspace: { kind: 'worktree', path: sample.repoPath, workingDir: sample.repoPath },
          material: { worktree: sample.repoPath },
        }),
        Date.now(),
      );
      db.close();
    };

    const runCrashAtStage = async (stage: 'after_mkdir_placeholder' | 'after_staging_rename', tRoot: string) => {
      const script = `
        import { migrateDaemonWorktrees } from ${JSON.stringify(resolve('src/daemon/worktrees-migration.ts'))};
        const res = await migrateDaemonWorktrees(
          { targetRoot: ${JSON.stringify(tRoot)} },
          {
            forceCrossDeviceFallback: true,
            onStageTransition: async (s) => {
              if (s === ${JSON.stringify(stage)}) process.exit(89);
            },
          },
        );
        console.error('unexpected migrate return:', JSON.stringify(res));
      `;
      await runCrashMigrationScript(script, { home, stateDir });
      for (const lockFile of [join(stateDir, 'worktrees-migration.lock'), join(sourceRoot, '.supervision-worktree-gc.lock')]) {
        const parsedLock = JSON.parse(readFileSync(lockFile, 'utf8')) as Record<string, unknown>;
        writeFileSync(lockFile, JSON.stringify({ ...parsedLock, startedAt: 0 }), 'utf8');
      }
    };

    // Boundary A: crash right after rename(stagingDst, dstRepo) before rename(srcRepo, stagingBackup)
    const sampleA = createSampleGitRepoWithWorktree(home, sourceRoot, { projectName: 'projA', taskId: 'tsk_xdev_pub' });
    writeFileSync(join(sampleA.repoPath, 'untracked.txt'), 'keep me\n', 'utf8');
    createPairedDb(sampleA);
    await runCrashAtStage('after_staging_rename', targetRoot);

    const movedA = join(targetRoot, sampleA.projectName, sampleA.sessionName, sampleA.assignmentId, 'repo');
    expect(existsSync(sampleA.repoPath)).toBe(true);
    expect(existsSync(movedA)).toBe(true);
    expect(readFileSync(join(movedA, 'untracked.txt'), 'utf8')).toBe('keep me\n');

    const { migrateDaemonWorktrees } = await import('../../src/daemon/worktrees-migration.js');
    const retryA = await migrateDaemonWorktrees({ targetRoot, updateConfig: false });
    expect(retryA.ok).toBe(true);
    expect(retryA.migrated[0]!.method).toBe('recovered');
    expect(retryA.dbUpdatedPairs).toBe(1);
    expect(existsSync(sampleA.repoPath)).toBe(false);
    expect(existsSync(sampleA.metadataPath)).toBe(false);
    expect(runGit(sampleA.mainRepo, ['worktree', 'list', '--porcelain'])).toContain(realpathSync(movedA));
    expect(readFileSync(join(movedA, 'untracked.txt'), 'utf8')).toBe('keep me\n');

    // Boundary B: crash right after mkdir(dstRepo) empty placeholder before rename(stagingDst, dstRepo)
    const targetB = join(home, 'target-xdevrec-b');
    const sampleB = createSampleGitRepoWithWorktree(home, sourceRoot, { projectName: 'projB', taskId: 'tsk_xdev_mk' });
    createPairedDb(sampleB);
    await runCrashAtStage('after_mkdir_placeholder', targetB);

    const movedB = join(targetB, sampleB.projectName, sampleB.sessionName, sampleB.assignmentId, 'repo');
    const retryB = await migrateDaemonWorktrees({ targetRoot: targetB, updateConfig: false });
    expect(retryB.ok).toBe(true);
    expect(retryB.migrated[0]!.method).toBe('recovered');
    expect(retryB.dbUpdatedPairs).toBe(1);
    expect(existsSync(sampleB.repoPath)).toBe(false);
    expect(existsSync(movedB)).toBe(true);
    expect(runGit(sampleB.mainRepo, ['worktree', 'list', '--porcelain'])).toContain(realpathSync(movedB));
  });

  it('fails closed when a moved target volume goes offline before DB update and cleanup, then completes once online', async () => {
    const home = makeTempDir('imcodes-wt-offline-');
    const stateDir = join(home, 'state');
    const sourceRoot = join(stateDir, 'worktrees');
    const targetC = join(home, 'target-xdevrec-c');
    mkdirSync(sourceRoot, { recursive: true });

    vi.stubEnv('HOME', home);
    vi.stubEnv('IMCODES_HOME', stateDir);
    vi.stubEnv('IMCODES_WORKTREES_ROOT', '');
    delete process.env['IMCODES_WORKTREES_ROOT'];

    const sampleC = createSampleGitRepoWithWorktree(home, sourceRoot, { projectName: 'projC', taskId: 'tsk_xdev_off' });
    const dbC = new DatabaseSync(join(stateDir, 'task-pairs.sqlite'));
    dbC.exec(`
      CREATE TABLE IF NOT EXISTS task_pairs (
        project TEXT NOT NULL,
        task_id TEXT NOT NULL,
        state_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (project, task_id)
      );
    `);
    dbC.prepare('INSERT INTO task_pairs (project, task_id, state_json, updated_at) VALUES (?, ?, ?, ?)').run(
      sampleC.projectName,
      sampleC.taskId,
      JSON.stringify({
        taskId: sampleC.taskId,
        workspace: { kind: 'worktree', path: sampleC.repoPath, workingDir: sampleC.repoPath },
        material: { worktree: sampleC.repoPath },
      }),
      Date.now(),
    );
    dbC.close();

    const { migrateDaemonWorktrees } = await import('../../src/daemon/worktrees-migration.js');
    const movedC = join(targetC, sampleC.projectName, sampleC.sessionName, sampleC.assignmentId, 'repo');
    const dstMetaC = join(targetC, sampleC.projectName, sampleC.sessionName, sampleC.assignmentId, 'metadata.json');
    const backupC = `${sampleC.repoPath}.migrating-offline`;
    mkdirSync(join(targetC, sampleC.projectName, sampleC.sessionName, sampleC.assignmentId), { recursive: true });
    runGit(sampleC.mainRepo, ['worktree', 'move', '--', sampleC.repoPath, movedC]);
    writeFileSync(dstMetaC, JSON.stringify({ taskId: sampleC.taskId, assignmentId: sampleC.assignmentId, sessionName: sampleC.sessionName, repoPath: movedC }), 'utf8');
    // Unmount/remove targetC to simulate offline volume at mountpoint.
    const offlineHoldingDir = join(home, 'offline-holding-c');
    renameSync(movedC, offlineHoldingDir);
    rmSync(targetC, { recursive: true, force: true });
    mkdirSync(targetC, { recursive: true });
    mkdirSync(backupC, { recursive: true });
    writeFileSync(join(backupC, 'marker.txt'), 'backup-preserved\n', 'utf8');
    writeFileSync(
      join(stateDir, 'worktrees-migration-journal.json'),
      JSON.stringify({
        version: 1,
        sourceRoot,
        targetRoot: targetC,
        records: [{
          status: 'moved',
          srcRepo: sampleC.repoPath,
          dstRepo: movedC,
          commonDir: join(sampleC.mainRepo, '.git'),
          isLinkedWorktree: true,
          hadGit: true,
          stagingBackup: backupC,
          srcMetadataPath: sampleC.metadataPath,
          dstMetadataPath: dstMetaC,
          metadataUpdated: true,
          method: 'copy_repair',
        }],
        updatedAt: Date.now(),
      }),
      'utf8',
    );
    const offlineRetry = await migrateDaemonWorktrees({ targetRoot: targetC, updateConfig: false });
    expect(offlineRetry.ok).toBe(false);
    expect(offlineRetry.failed).toHaveLength(1);
    expect(offlineRetry.dbUpdatedPairs).toBe(0);
    expect(existsSync(backupC)).toBe(true);
    expect(existsSync(sampleC.metadataPath)).toBe(true);
    expect(existsSync(dstMetaC)).toBe(false);
    expect(existsSync(join(stateDir, 'worktrees-migration-journal.json'))).toBe(true);

    // Bring volume back online -> retry now verifies movedC + Git registration, repairs DB, cleans backup & srcMetadata.
    mkdirSync(join(targetC, sampleC.projectName, sampleC.sessionName, sampleC.assignmentId), { recursive: true });
    renameSync(offlineHoldingDir, movedC);
    const onlineRetry = await migrateDaemonWorktrees({ targetRoot: targetC });
    expect(onlineRetry.ok).toBe(true);
    expect(onlineRetry.dbUpdatedPairs).toBe(1);
    expect(onlineRetry.configUpdated).toBe(true);
    expect(existsSync(backupC)).toBe(false);
    expect(existsSync(sampleC.metadataPath)).toBe(false);
  });

  it('refuses metadata publish without hard-link atomicity on ENOTSUP and preserves racing destination metadata file', async () => {
    const home = makeTempDir('imcodes-wt-enotsup-');
    const stateDir = join(home, 'state');
    const sourceRoot = join(stateDir, 'worktrees');
    const targetRoot = join(home, 'target-enotsup');
    mkdirSync(sourceRoot, { recursive: true });

    vi.stubEnv('HOME', home);
    vi.stubEnv('IMCODES_HOME', stateDir);
    vi.stubEnv('IMCODES_WORKTREES_ROOT', '');
    delete process.env['IMCODES_WORKTREES_ROOT'];

    const sample = createSampleGitRepoWithWorktree(home, sourceRoot, { taskId: 'tsk_enotsup' });
    const dstMeta = join(targetRoot, sample.projectName, sample.sessionName, sample.assignmentId, 'metadata.json');
    const { migrateDaemonWorktrees } = await import('../../src/daemon/worktrees-migration.js');

    const failRes = await migrateDaemonWorktrees(
      { targetRoot, updateConfig: false },
      {
        forceCrossDeviceFallback: true,
        beforeMetadataPublish: async (metaPath) => {
          writeFileSync(metaPath, 'racing-existing-metadata', 'utf8');
        },
        linkMetadata: async () => {
          const err = new Error('Operation not supported') as NodeJS.ErrnoException;
          err.code = 'ENOTSUP';
          throw err;
        },
      },
    );
    expect(failRes.ok).toBe(false);
    expect(failRes.failed).toHaveLength(1);
    expect(failRes.failed[0]!.error).toMatch(/ENOTSUP/);
    // Racing destination metadata must remain completely untouched, and source repo + metadata must roll back intact.
    expect(readFileSync(dstMeta, 'utf8')).toBe('racing-existing-metadata');
    expect(existsSync(sample.repoPath)).toBe(true);
    expect(existsSync(sample.metadataPath)).toBe(true);
    expect(runGit(sample.mainRepo, ['worktree', 'list', '--porcelain'])).toContain(realpathSync(sample.repoPath));
  });

  it('preserves both source and published destination when source has uncommitted edits or new untracked files after publish interrupt', async () => {
    const home = makeTempDir('imcodes-wt-diverge-');
    const stateDir = join(home, 'state');
    const sourceRoot = join(stateDir, 'worktrees');
    const targetRoot = join(home, 'target-diverge');
    mkdirSync(sourceRoot, { recursive: true });

    const sample = createSampleGitRepoWithWorktree(home, sourceRoot, { taskId: 'tsk_diverge' });

    const crashScript = `
      import { migrateDaemonWorktrees } from ${JSON.stringify(resolve('src/daemon/worktrees-migration.ts'))};
      const res = await migrateDaemonWorktrees(
        { targetRoot: ${JSON.stringify(targetRoot)} },
        {
          forceCrossDeviceFallback: true,
          onStageTransition: async (stage) => {
            if (stage === 'after_staging_rename') process.exit(89);
          },
        },
      );
      console.error('unexpected migrate return:', JSON.stringify(res));
    `;
    await runCrashMigrationScript(crashScript, { home, stateDir });

    for (const lockFile of [join(stateDir, 'worktrees-migration.lock'), join(sourceRoot, '.supervision-worktree-gc.lock')]) {
      const parsedLock = JSON.parse(readFileSync(lockFile, 'utf8')) as Record<string, unknown>;
      writeFileSync(lockFile, JSON.stringify({ ...parsedLock, startedAt: 0 }), 'utf8');
    }

    // Mutate source worktree AFTER the publish interrupt: edit uncommitted file AND add a new untracked file.
    writeFileSync(join(sample.repoPath, 'uncommitted.txt'), 'newer user edit after crash\n', 'utf8');
    writeFileSync(join(sample.repoPath, 'new-untracked.txt'), 'brand new file\n', 'utf8');

    vi.stubEnv('HOME', home);
    vi.stubEnv('IMCODES_HOME', stateDir);
    vi.stubEnv('IMCODES_WORKTREES_ROOT', '');
    delete process.env['IMCODES_WORKTREES_ROOT'];

    const { migrateDaemonWorktrees } = await import('../../src/daemon/worktrees-migration.js');
    const retryRes = await migrateDaemonWorktrees({ targetRoot });
    expect(retryRes.ok).toBe(false);
    expect(retryRes.failed).toHaveLength(1);
    expect(retryRes.failed[0]!.error).toMatch(/Content divergence/i);
    expect(retryRes.configUpdated).toBe(false);

    const movedRepo = join(targetRoot, sample.projectName, sample.sessionName, sample.assignmentId, 'repo');
    expect(readFileSync(join(sample.repoPath, 'uncommitted.txt'), 'utf8')).toBe('newer user edit after crash\n');
    expect(readFileSync(join(sample.repoPath, 'new-untracked.txt'), 'utf8')).toBe('brand new file\n');
    expect(readFileSync(join(movedRepo, 'uncommitted.txt'), 'utf8')).toBe('dirty working file\n');
    expect(existsSync(join(movedRepo, 'new-untracked.txt'))).toBe(false);
    expect(existsSync(sample.metadataPath)).toBe(true);
    expect(existsSync(join(stateDir, 'worktrees-migration-journal.json'))).toBe(true);
  });

  it('preserves external empty destination directory inode and permissions when created after staged journal write before placeholder mkdir', async () => {
    const home = makeTempDir('imcodes-wt-extempty-');
    const stateDir = join(home, 'state');
    const sourceRoot = join(stateDir, 'worktrees');
    const targetRoot = join(home, 'target-extempty');
    mkdirSync(sourceRoot, { recursive: true });

    const sample = createSampleGitRepoWithWorktree(home, sourceRoot, { taskId: 'tsk_extempty' });

    const crashScript = `
      import { migrateDaemonWorktrees } from ${JSON.stringify(resolve('src/daemon/worktrees-migration.ts'))};
      const res = await migrateDaemonWorktrees(
        { targetRoot: ${JSON.stringify(targetRoot)} },
        {
          forceCrossDeviceFallback: true,
          onStageTransition: async (stage) => {
            if (stage === 'after_staged_before_mkdir') process.exit(89);
          },
        },
      );
      console.error('unexpected migrate return:', JSON.stringify(res));
    `;
    await runCrashMigrationScript(crashScript, { home, stateDir });

    for (const lockFile of [join(stateDir, 'worktrees-migration.lock'), join(sourceRoot, '.supervision-worktree-gc.lock')]) {
      const parsedLock = JSON.parse(readFileSync(lockFile, 'utf8')) as Record<string, unknown>;
      writeFileSync(lockFile, JSON.stringify({ ...parsedLock, startedAt: 0 }), 'utf8');
    }

    // External actor creates an empty directory at dstRepo with distinct permissions before retry.
    const dstRepo = join(targetRoot, sample.projectName, sample.sessionName, sample.assignmentId, 'repo');
    mkdirSync(dstRepo, { recursive: true });
    chmodSync(dstRepo, 0o700);
    const extStatBefore = lstatSync(dstRepo);

    vi.stubEnv('HOME', home);
    vi.stubEnv('IMCODES_HOME', stateDir);
    vi.stubEnv('IMCODES_WORKTREES_ROOT', '');
    delete process.env['IMCODES_WORKTREES_ROOT'];

    const { migrateDaemonWorktrees } = await import('../../src/daemon/worktrees-migration.js');
    const retryRes = await migrateDaemonWorktrees({ targetRoot });
    expect(retryRes.ok).toBe(false);
    expect(retryRes.failed).toHaveLength(1);
    expect(retryRes.failed[0]!.error).toMatch(/Destination conflict/i);
    expect(retryRes.configUpdated).toBe(false);

    // External empty directory must retain its exact inode and mode, and source repo + journal stay intact.
    const extStatAfter = lstatSync(dstRepo);
    expect(extStatAfter.ino).toBe(extStatBefore.ino);
    expect(extStatAfter.dev).toBe(extStatBefore.dev);
    expect(extStatAfter.mode & 0o777).toBe(0o700);
    expect(existsSync(sample.repoPath)).toBe(true);
    expect(existsSync(join(stateDir, 'worktrees-migration-journal.json'))).toBe(true);
    expect(retryRes.failed[0]!.error).toContain(dstRepo);
    expect(retryRes.failed[0]!.error).toContain(sample.repoPath);

    // After manual inspection & removal of the empty directory, retry completes migration cleanly.
    rmSync(dstRepo, { recursive: true, force: true });
    const recoveredAfterManualCleanup = await migrateDaemonWorktrees({ targetRoot });
    expect(recoveredAfterManualCleanup.ok).toBe(true);
    expect(recoveredAfterManualCleanup.configUpdated).toBe(true);
    expect(existsSync(sample.repoPath)).toBe(false);
    expect(existsSync(dstRepo)).toBe(true);
    expect(existsSync(join(stateDir, 'worktrees-migration-journal.json'))).toBe(false);
  });

  it('preserves both source and published destination on retry when only file or directory permissions changed after publish interrupt', async () => {
    if (process.platform === 'win32') return;
    const home = makeTempDir('imcodes-wt-chmod-');
    const stateDir = join(home, 'state');
    const sourceRoot = join(stateDir, 'worktrees');
    const targetRoot = join(home, 'target-chmod');
    mkdirSync(sourceRoot, { recursive: true });

    const sample = createSampleGitRepoWithWorktree(home, sourceRoot, { taskId: 'tsk_chmod' });
    mkdirSync(join(sample.repoPath, 'sub'), { recursive: true });
    writeFileSync(join(sample.repoPath, 'sub', 'secret.txt'), 'same bytes\n', 'utf8');
    chmodSync(join(sample.repoPath, 'sub', 'secret.txt'), 0o644);
    chmodSync(join(sample.repoPath, 'sub'), 0o755);

    const crashScript = `
      import { migrateDaemonWorktrees } from ${JSON.stringify(resolve('src/daemon/worktrees-migration.ts'))};
      const res = await migrateDaemonWorktrees(
        { targetRoot: ${JSON.stringify(targetRoot)} },
        {
          forceCrossDeviceFallback: true,
          onStageTransition: async (stage) => {
            if (stage === 'after_staging_rename') process.exit(89);
          },
        },
      );
      console.error('unexpected migrate return:', JSON.stringify(res));
    `;
    await runCrashMigrationScript(crashScript, { home, stateDir });

    for (const lockFile of [join(stateDir, 'worktrees-migration.lock'), join(sourceRoot, '.supervision-worktree-gc.lock')]) {
      const parsedLock = JSON.parse(readFileSync(lockFile, 'utf8')) as Record<string, unknown>;
      writeFileSync(lockFile, JSON.stringify({ ...parsedLock, startedAt: 0 }), 'utf8');
    }

    // Tighten permissions on existing file AND directory WITHOUT altering any file bytes.
    chmodSync(join(sample.repoPath, 'sub', 'secret.txt'), 0o600);
    chmodSync(join(sample.repoPath, 'sub'), 0o700);
    chmodSync(sample.repoPath, 0o700);

    vi.stubEnv('HOME', home);
    vi.stubEnv('IMCODES_HOME', stateDir);
    vi.stubEnv('IMCODES_WORKTREES_ROOT', '');
    delete process.env['IMCODES_WORKTREES_ROOT'];

    const { migrateDaemonWorktrees } = await import('../../src/daemon/worktrees-migration.js');
    const retryRes = await migrateDaemonWorktrees({ targetRoot });
    expect(retryRes.ok).toBe(false);
    expect(retryRes.failed).toHaveLength(1);
    expect(retryRes.failed[0]!.error).toMatch(/Content divergence/i);
    expect(retryRes.configUpdated).toBe(false);
    expect(lstatSync(join(sample.repoPath, 'sub', 'secret.txt')).mode & 0o777).toBe(0o600);
    expect(lstatSync(join(sample.repoPath, 'sub')).mode & 0o777).toBe(0o700);
    expect(lstatSync(sample.repoPath).mode & 0o777).toBe(0o700);
    expect(existsSync(join(stateDir, 'worktrees-migration-journal.json'))).toBe(true);
  });
});
